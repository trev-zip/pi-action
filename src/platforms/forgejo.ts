import * as core from "@actions/core";
import * as github from "@actions/github";

import type {
  ActionUser,
  GiteaCommentResponse,
  GiteaReviewCommentResponse,
  GiteaReviewResponse,
  GiteaUserResponse,
  McpReleaseAsset,
  PlatformClient,
  PlatformMcp,
  PullRequestNote,
  PullRequestReview,
  SubmittedReview,
} from "../types.ts";
import { errorMessage } from "../utils.ts";
import { getPullRequestHeadSha, getPullRequestNumber, getServerUrl } from "./context.ts";
import { parseGiteaComment, parseGiteaReview, parseGiteaReviewComment } from "./reviews.ts";

const FORGEJO_MCP_VERSION = "2.30.2";

// forgejo-mcp has no read-only mode and annotates every tool as destructive,
// so pi only gets these read tools. Exposing all 128 tools would also add
// tens of thousands of schema characters to every model request.
const FORGEJO_MCP_TOOLS = [
  "get_file_content",
  "get_repo_tree",
  "list_repo_contents",
  "list_repo_commits",
  "list_branches",
  "list_releases",
  "get_latest_release",
  "get_issue_by_index",
  "get_issue_comment",
  "list_repo_issues",
  "list_issue_comments",
  "list_repo_labels",
  "list_repo_milestones",
  "get_pull_request_by_index",
  "get_pull_request_diff",
  "list_pull_request_files",
  "list_repo_pull_requests",
  "list_pull_reviews",
  "get_pull_review",
  "list_pull_review_comments",
  "list_workflow_runs",
  "get_workflow_run",
];

const MAX_PAGES = 100;

const REVIEW_EVENTS = {
  comment: "COMMENT",
  request_changes: "REQUEST_CHANGES",
  approve: "APPROVED",
} as const;

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export const forgejoMcp: PlatformMcp = {
  createServerConfig(executable, serverUrl) {
    return {
      name: "forgejo",
      command: executable,
      tokenEnvVar: "FORGEJO_ACCESS_TOKEN",
      args: ["--transport", "stdio", "--url", serverUrl],
      env: {
        FORGEJO_USER_AGENT: "pi-action",
      },
      tools: FORGEJO_MCP_TOOLS,
    };
  },

  getReleaseAsset: getForgejoMcpReleaseAsset,

  getReleaseAssetUrl(nodePlatform = process.platform, arch = process.arch) {
    const asset = getForgejoMcpReleaseAsset(nodePlatform, arch);
    return `https://git.b4mad.industries/agentic-forges/forgejo-mcp/releases/download/v${asset.version}/${asset.assetName}`;
  },

  getExecutableOverride() {
    return process.env.FORGEJO_MCP_PATH;
  },
};

export class ForgejoPlatformClient implements PlatformClient {
  readonly type = "forgejo";
  readonly mcp = forgejoMcp;
  readonly token: string;

  constructor(token: string) {
    this.token = token;
  }

  async getActionUser(): Promise<ActionUser> {
    const response = await forgejoRequest<GiteaUserResponse>("GET", "/user", this.token);
    const login = response.login ?? response.username ?? response.name;

    if (!login) {
      throw new Error("forgejo user response did not include a login");
    }

    const id = response.id ?? login;
    const host = new URL(getServerUrl()).hostname;

    return {
      login,
      id,
      email: response.email || `${id}+${login}@users.noreply.${host}`,
    };
  }

  async postPullRequestComment(body: string): Promise<void> {
    const { owner, repo } = github.context.repo;
    await forgejoRequest(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${getPullRequestNumber()}/comments`,
      this.token,
      { body },
    );

    core.info("Posted pi pull request comment");
  }

  async listPullRequestFiles(): Promise<string[]> {
    const files = await forgejoPages<{ filename?: string }>(
      `${pullRequestRoute()}/files`,
      this.token,
    );
    return files.flatMap((file) => (file.filename ? [file.filename] : []));
  }

  async createPullRequestReview(review: PullRequestReview): Promise<void> {
    const { owner, repo } = github.context.repo;
    await forgejoRequest(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${getPullRequestNumber()}/reviews`,
      this.token,
      {
        event: REVIEW_EVENTS[review.event],
        body: review.body,
        commit_id: getPullRequestHeadSha(),
        // new_position is the line number in the new version of the file.
        comments: review.comments.map((comment) => ({
          path: comment.path,
          body: comment.body,
          new_position: comment.line,
        })),
      },
    );

    core.info("Posted pi pull request review");
  }

  async listPullRequestReviews(): Promise<SubmittedReview[]> {
    const reviews = await forgejoPages<GiteaReviewResponse>(
      `${pullRequestRoute()}/reviews`,
      this.token,
    );
    return reviews.flatMap(parseGiteaReview);
  }

  async listPullRequestReviewComments(reviewId: number): Promise<PullRequestNote[]> {
    const comments = await forgejoRequest<GiteaReviewCommentResponse[]>(
      "GET",
      `${pullRequestRoute()}/reviews/${reviewId}/comments`,
      this.token,
    );
    return comments.flatMap(parseGiteaReviewComment);
  }

  async listPullRequestComments(since: string): Promise<PullRequestNote[]> {
    const { owner, repo } = github.context.repo;
    const comments = await forgejoPages<GiteaCommentResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${getPullRequestNumber()}/comments?since=${encodeURIComponent(since)}`,
      this.token,
    );
    return comments.flatMap(parseGiteaComment);
  }

  async setPullRequestAutomerge(enabled: boolean): Promise<void> {
    const { owner, repo } = github.context.repo;
    const route = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${getPullRequestNumber()}/merge`;

    try {
      if (enabled) {
        await forgejoRequest("POST", route, this.token, {
          Do: "merge",
          merge_when_checks_succeed: true,
        });
        core.info("Enabled forgejo pull request automerge");
        return;
      }

      await forgejoRequest("DELETE", route, this.token);
      core.info("Disabled forgejo pull request automerge");
    } catch (error) {
      const suffix = error instanceof HttpError ? `HTTP ${error.status}` : errorMessage(error);
      core.warning(
        `Could not ${enabled ? "enable" : "disable"} forgejo pull request automerge: ${suffix}`,
      );
    }
  }

  async updateRepositoryAuthSecret(secretName: string, value: string): Promise<void> {
    const { owner, repo } = github.context.repo;
    await forgejoRequest(
      "PUT",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/secrets/${encodeURIComponent(secretName)}`,
      this.token,
      { data: value },
    );
  }
}

function getForgejoMcpReleaseAsset(
  nodePlatform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): McpReleaseAsset {
  const os = getForgejoMcpOs(nodePlatform);
  const releaseArch = getForgejoMcpArch(arch);

  if (!os || !releaseArch) {
    throw new Error(`Unsupported Forgejo MCP platform: ${nodePlatform} (${arch})`);
  }

  return {
    cacheName: "forgejo-mcp",
    version: FORGEJO_MCP_VERSION,
    target: `${os}-${releaseArch}`,
    assetName: `forgejo-mcp_${FORGEJO_MCP_VERSION}_${os}_${releaseArch}.tar.gz`,
    format: "tar",
    executableNames: ["forgejo-mcp"],
  };
}

function getForgejoMcpOs(platform: NodeJS.Platform): string | null {
  if (platform === "linux") {
    return "linux";
  }

  if (platform === "darwin") {
    return "darwin";
  }

  return null;
}

function getForgejoMcpArch(arch: string): string | null {
  if (arch === "x64") {
    return "amd64";
  }

  if (arch === "arm64") {
    return "arm64";
  }

  return null;
}

function pullRequestRoute(): string {
  const { owner, repo } = github.context.repo;
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${getPullRequestNumber()}`;
}

// The server caps the page size, so read pages until one comes back empty.
async function forgejoPages<T>(route: string, token: string): Promise<T[]> {
  const items: T[] = [];
  const separator = route.includes("?") ? "&" : "?";

  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await forgejoRequest<T[]>(
      "GET",
      `${route}${separator}page=${page}&limit=50`,
      token,
    );

    if (response.length === 0) {
      break;
    }

    items.push(...response);
  }

  return items;
}

async function forgejoRequest<T = unknown>(
  method: string,
  route: string,
  token: string,
  body?: unknown,
): Promise<T> {
  const url = new URL(`api/v1${route}`, ensureTrailingSlash(getServerUrl()));
  const response = await fetch(url, {
    method,
    headers: {
      accept: "application/json",
      authorization: `token ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();

  if (!response.ok) {
    throw new HttpError(response.status, text || response.statusText);
  }

  if (!text) {
    return undefined as T;
  }

  return JSON.parse(text) as T;
}

function ensureTrailingSlash(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}
