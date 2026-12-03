---
name: fix-vulnerable
description: Fixes failures reported by the vulnerable workflow, which runs npm audit, flake-checker and zizmor. Use when the vulnerable workflow fails, or when asked about an npm advisory, an outdated nixpkgs input or a zizmor finding.
---

# Fix Vulnerable

The `vulnerable` workflow in `.forgejo/workflows` runs weekly, with a job for each tool. Read the failed job's log to find which tool failed and why, then reproduce it locally in the `vulnerable` dev shell:

```sh
nix develop .#vulnerable -c npm audit --audit-level moderate --omit=dev
nix develop .#vulnerable -c flake-checker -f
nix develop .#vulnerable -c zizmor .forgejo/workflows .github/workflows
```

## npm audit

Renovate opens automerging fix PRs for vulnerable direct dependencies, so check for an open Renovate PR first. A failure without one is usually a transitive dependency. The job omits dev dependencies, so an advisory in one doesn't fail it.

1. Update the vulnerable package within its current requirements with `npm update <package>`, or fix every advisory that has such an update with `npm audit fix`. Don't use `--force`, which installs semver-major updates of direct dependencies.
2. If a dependent's version requirement rules out the patched version, update the direct dependency that pulls it in, by raising its range in `package.json`, for example with `npm install <package>@<version>`. Find it with `npm explain <package>` or `npm ls <package>`.
3. If no release of the direct dependency allows the patched version, force it with an entry in `package.json` `overrides`, scoped to the dependent that pulls it in, then run `npm install`, and tell the user:

   ```json
   {
     "overrides": {
       "<dependent>": {
         "<package>": "<patched version>"
       }
     }
   }
   ```

4. Only when no patched version exists, or the vulnerable code is unreachable, tell the user. npm audit has no ignore file, so the advisory can't be ignored. Leave `--audit-level` and `--omit=dev` in the workflow as they are unless the user asks to change them.

The flake reads `package-lock.json` directly with `importNpmLock`, so changing the lock file needs no hash update. `build/` holds the committed action bundle, so run `npm run build` after changing dependencies and commit any changes to it.

## flake-checker

flake-checker fails when a nixpkgs input is outdated (over 30 days old), not owned by `NixOS`, or tracks an unsupported branch. Renovate only updates Nix inputs during its weekly lock file maintenance, which automerges.

1. Check for an open Renovate lock file maintenance PR. If one exists, its checks are probably failing, so fix the failure on that PR's branch instead of opening a competing one.
2. Otherwise run `nix flake update`, then fix anything the update breaks.
3. For an owner or branch failure, change the input's URL in `flake.nix` to a supported `NixOS/nixpkgs` branch.

## zizmor

zizmor audits the workflows for security issues. The `vulnerable` workflow only audits `.forgejo/workflows`, but `nix flake check` also audits `.github/workflows` and `action.yaml` offline. CI runs its online audits with a GitHub token. Locally, set `GH_TOKEN` to enable them, for example with `GH_TOKEN=$(gh auth token)`, or they're skipped.

1. Fix the finding in every forge directory that has the workflow, not only the one that failed. The forges' workflows differ: GitHub sets `permissions`, while Forgejo doesn't support them and uses `enable-openid-connect`. Adapt the fix to each forge rather than copying it.
2. Pinned action updates (`unpinned-uses`, known vulnerable versions) are Renovate's job, so check for an open Renovate PR first.
3. Only when a finding doesn't apply to a forge, ignore it with an inline `# zizmor: ignore[<audit>]` comment on the flagged line, as the Forgejo workflows do for `excessive-permissions`.

## Finish

Run `nix flake check`, and confirm each tool that failed now passes locally.
