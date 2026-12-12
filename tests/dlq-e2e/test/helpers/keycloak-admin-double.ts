import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export interface TestDirectoryUser {
  id: string;
  username: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  enabled: boolean;
  emailVerified?: boolean;
}

/** Only the Admin API boundary is fake; identity and authorization workers stay real. */
export async function startKeycloakAdminDouble(realm: string, seed: TestDirectoryUser[]) {
  const users = new Map(seed.map((user) => [user.id, { ...user }]));
  const serviceToken = `test-service-${randomUUID()}`;
  const adminPath = `/admin/realms/${encodeURIComponent(realm)}/users`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://fixture.local');
    const json = (status: number, value?: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(value === undefined ? undefined : JSON.stringify(value));
    };
    try {
      if (request.method === 'POST' && url.pathname === `/realms/${encodeURIComponent(realm)}/protocol/openid-connect/token`) {
        let body = '';
        for await (const chunk of request) body += chunk;
        if (new URLSearchParams(body).get('grant_type') !== 'client_credentials') return json(400);
        return json(200, { access_token: serviceToken, expires_in: 300, token_type: 'Bearer' });
      }
      if (request.headers.authorization !== `Bearer ${serviceToken}`) return json(401);
      const idPath = url.pathname.startsWith(`${adminPath}/`)
        ? decodeURIComponent(url.pathname.slice(adminPath.length + 1)) : undefined;
      if (request.method === 'GET' && (url.pathname === adminPath || idPath === 'count')) {
        let result = [...users.values()];
        const username = url.searchParams.get('username');
        const search = url.searchParams.get('search')?.toLowerCase();
        const enabled = url.searchParams.get('enabled');
        if (username) result = result.filter((user) => user.username.toLowerCase() === username.toLowerCase());
        if (search) result = result.filter((user) => [user.username, user.email, user.firstName, user.lastName].some((value) => value?.toLowerCase().includes(search)));
        if (enabled !== null) result = result.filter((user) => user.enabled === (enabled === 'true'));
        if (idPath === 'count') return json(200, result.length);
        const first = Number(url.searchParams.get('first') ?? 0);
        const max = Number(url.searchParams.get('max') ?? 100);
        return json(200, result.slice(first, first + max));
      }
      if (request.method === 'POST' && url.pathname === adminPath) {
        let body = '';
        for await (const chunk of request) body += chunk;
        const input = JSON.parse(body);
        if ([...users.values()].some((user) => user.username === input.username)) return json(409);
        const user = { ...input, id: randomUUID() };
        users.set(user.id, user);
        response.setHeader('location', `${adminPath}/${user.id}`);
        return json(201);
      }
      const [userId, action] = (idPath ?? '').split('/');
      const user = users.get(userId);
      if (!user) return json(404);
      if ((request.method === 'PUT' && action === 'reset-password') ||
        (request.method === 'POST' && action === 'logout')) {
        // Password/session behavior remains covered by the real identity E2E suite.
        for await (const _chunk of request) { /* Drain the request body. */ }
        return json(204);
      }
      if (action) return json(404);
      if (request.method === 'GET') return json(200, user);
      if (request.method === 'PUT') {
        let body = '';
        for await (const chunk of request) body += chunk;
        users.set(user.id, { ...user, ...JSON.parse(body), id: user.id });
        return json(204);
      }
      return json(405);
    } catch { return json(400); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    async close() { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); },
  };
}
