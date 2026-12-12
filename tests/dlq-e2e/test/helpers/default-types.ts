type Post = (url: string, body: object) => Promise<{ statusCode: number; body: any }>;

/**
 * Creates one project type and one task type as admin, then returns a function
 * that adds the matching `typeId` to a create body that does not name one.
 */
export async function createDefaultTypes(post: Post) {
  const ids: string[] = [];
  for (const url of ['/project-types', '/task-types']) {
    const response = await post(url, { code: 'E2E_DEFAULT', name: 'E2E default', color: 'brand', icon: 'folder' });
    if (response.statusCode !== 201)
      throw new Error(`POST ${url} returned ${response.statusCode}: ${JSON.stringify(response.body)}`);
    ids.push(response.body.id);
  }
  const [projectTypeId, taskTypeId] = ids;
  return (method: string, url: string, body: unknown): any => {
    if (method !== 'POST' || !body) return body;
    if (url === '/projects') return { typeId: projectTypeId, ...(body as object) };
    if (/^\/projects\/[^/]+\/tasks$/.test(url)) return { typeId: taskTypeId, ...(body as object) };
    return body;
  };
}

export type WithDefaultType = Awaited<ReturnType<typeof createDefaultTypes>>;
