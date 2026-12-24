const MAX_PAGES = 100;

// Reads a list the Forgejo and Gitea APIs return in pages. The servers cap the
// page size, so read pages until one comes back empty, which Forgejo sends as
// null for some lists. Only for routes that take a page: the servers ignore it
// on the others, where every page is the whole list.
export async function readPages<T>(
  route: string,
  request: (route: string) => Promise<T[] | null>,
): Promise<T[]> {
  const items: T[] = [];

  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await request(`${route}?page=${page}&limit=50`);

    if (!response?.length) {
      break;
    }

    items.push(...response);
  }

  return items;
}
