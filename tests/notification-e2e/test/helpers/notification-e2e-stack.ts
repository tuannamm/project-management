import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import * as amqp from 'amqplib';
import { createConnection, type Connection } from 'mongoose';
import {
  startMongoReplicaSet,
  withDatabaseName,
  type MongoReplicaSetHandle,
} from '@lib-infrastructure/database/testing';
import { INBOX_COLLECTION } from '@lib-infrastructure/events';
import { EVENT_VERSION_HEADER } from '@lib-infrastructure/rabbitmq';
import { CentrifugoTestClient } from 'w-notification/testing';

export type ActorKey =
  | 'admin'
  | 'senior1'
  | 'senior2'
  | 'pm'
  | 'member'
  | 'member2';

export interface StackActor {
  readonly id: string;
  readonly token: string;
}

export const PLAN_ROUTING_KEYS = [
  'approval_request.created',
  'approval_request.approved',
  'approval_request.rejected',
  'task.assigned',
  'project.member_added',
  'project.manager_changed',
] as const;

const PASSWORD = 'Notification-Test-Only!42';

const docker = (...args: string[]): string =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  }).trim();

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to allocate free TCP port');
  }
  const { port } = address;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function until<T>(
  fn: () =>
    | Promise<T | false | null | undefined>
    | T
    | false
    | null
    | undefined,
  description = 'condition',
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  const detail =
    lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out waiting for ${description}${detail}`);
}

export type DbCollection = ReturnType<NonNullable<Connection['db']>['collection']>;

export interface NotificationE2EStack {
  readonly users: Record<ActorKey, StackActor>;
  readonly exchange: string;
  readonly notificationQueue: string;
  readonly mongoConn: Connection;
  readonly notificationsCol: DbCollection;
  readonly outboxCol: DbCollection;
  readonly inboxCol: DbCollection;
  httpRequest<T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    actor: ActorKey | undefined,
    body?: unknown,
  ): Promise<{ statusCode: number; body: T }>;
  openClient(actor: ActorKey): Promise<CentrifugoTestClient>;
  stopCentrifugo(): Promise<void>;
  startCentrifugo(): Promise<void>;
  publishRawEvent(
    routingKey: string,
    envelope: Record<string, unknown>,
  ): Promise<void>;
  getNotificationDlqCount(): Promise<number>;
  close(): Promise<void>;
}

export async function startNotificationE2EStack(): Promise<NotificationE2EStack> {
  const repoRoot = path.resolve(__dirname, '../../../..');
  const workspaceApps = path.join(repoRoot, 'apps');
  const rulesPath = path.join(repoRoot, 'config/w-notification/rules.json');
  const templatesPath = path.join(
    repoRoot,
    'config/w-notification/templates.json',
  );
  const gatewayRequire = createRequire(
    path.join(workspaceApps, 'api-gateway/package.json'),
  );

  const prefix = process.env.TEST_CONTAINER_PREFIX?.trim() || 'n5b';
  const suffix = randomUUID().slice(0, 8);
  const label = process.env.AO_SESSION_ID || `${prefix}-${suffix}`;
  const networkName = `${prefix}-net-${suffix}`;
  const realm = `pm-n5b-${suffix}`;
  const exchange = 'pm.events';
  const notificationQueue = 'w-notification';
  const resourceQueue = `w-resource-management.${suffix}`;
  const approvalQueue = `w-manage-approval.${suffix}`;
  const identityQueue = `w-identity.${suffix}`;
  const centrifugoApiKey = `n5b-centrifugo-key-${suffix}`;

  const mongoName = `${prefix}-mongo-${suffix}`;
  const rabbitName = `${prefix}-rmq-${suffix}`;
  const redisName = `${prefix}-redis-${suffix}`;
  const keycloakName = `${prefix}-kc-${suffix}`;
  const centrifugoName = `${prefix}-centrifugo-${suffix}`;

  const children: ChildProcess[] = [];
  const outputs = new Map<string, string>();
  const openClients: CentrifugoTestClient[] = [];
  const startedContainers: string[] = [];

  let networkCreated = false;
  let mongoHandle: MongoReplicaSetHandle | undefined;
  let mongoConn: Connection | undefined;
  let amqpConn: amqp.ChannelModel | undefined;
  let amqpChannel: amqp.ConfirmChannel | undefined;
  let gatewayRuntime: any;
  let gatewayHttp: any;
  let centrifugoPort = 0;

  async function stopChild(proc: ChildProcess): Promise<void> {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = once(proc, 'exit');
    proc.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (proc.exitCode === null) {
        proc.kill('SIGKILL');
      }
    }, 5_000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }

  async function close(): Promise<void> {
    const errors: unknown[] = [];
    const safe = async (labelName: string, action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (err) {
        errors.push(
          new Error(
            `${labelName}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    };

    for (const client of openClients) {
      await client.close().catch(() => undefined);
    }
    if (gatewayHttp) {
      await safe('gatewayHttp.close', () => gatewayHttp.close());
    }
    if (gatewayRuntime) {
      gatewayRuntime.discovery?.close();
      await safe('gatewayRuntime.transport.close', () =>
        gatewayRuntime.transport?.close(),
      );
    }
    for (const child of [...children].reverse()) {
      await safe('stopChild', () => stopChild(child));
    }
    await Promise.race([
      (async () => {
        await amqpChannel?.close().catch(() => undefined);
        await amqpConn?.close().catch(() => undefined);
      })(),
      delay(2_000),
    ]);
    if (mongoConn) {
      await mongoConn.close().catch(() => undefined);
    }
    if (mongoHandle) {
      await safe('mongoHandle.stop', () => mongoHandle!.stop());
    }
    for (const container of [...startedContainers].reverse()) {
      try {
        docker('rm', '--force', container);
      } catch {
        // Container may already be removed (--rm on stop).
      }
    }
    if (networkCreated) {
      try {
        docker('network', 'rm', networkName);
      } catch {
        // Network already removed or unused.
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Notification E2E cleanup failed');
    }
  }

  try {
    docker('network', 'create', networkName);
    networkCreated = true;

    // 1. MongoDB replica set (random host port via testing helper)
    mongoHandle = await startMongoReplicaSet({ label });
    try {
      docker('rename', mongoHandle.containerId, mongoName);
    } catch {
      // Keep generated name if rename fails.
    }
    const dbUri = withDatabaseName(
      mongoHandle.uri,
      `notification_e2e_${suffix}`,
    );

    // 2. RabbitMQ (random host port)
    docker(
      'run',
      '--detach',
      '--rm',
      '--name',
      rabbitName,
      '--label',
      `ao.session=${label}`,
      '--publish',
      '127.0.0.1::5672',
      'rabbitmq:3.13-management',
    );
    startedContainers.push(rabbitName);
    const rabbitPort = docker('port', rabbitName, '5672/tcp').split(':').at(-1);
    const rabbitUri = `amqp://guest:guest@127.0.0.1:${rabbitPort}`;

    await until(async () => {
      const conn = await amqp.connect(rabbitUri, { timeout: 2_000 });
      await conn.close();
      return true;
    }, 'RabbitMQ ready', 90_000);

    // 3. Redis (on isolated Docker bridge network)
    docker(
      'run',
      '--detach',
      '--rm',
      '--name',
      redisName,
      '--network',
      networkName,
      '--label',
      `ao.session=${label}`,
      'redis:7.4-alpine',
    );
    startedContainers.push(redisName);
    await until(
      () => docker('exec', redisName, 'redis-cli', 'ping') === 'PONG',
      'Redis ready',
      30_000,
    );

    // 4. Keycloak (random host port, connected to same bridge network for Centrifugo JWKS)
    docker(
      'run',
      '--detach',
      '--rm',
      '--name',
      keycloakName,
      '--network',
      networkName,
      '--label',
      `ao.session=${label}`,
      '--publish',
      '127.0.0.1::8080',
      '-e',
      'KEYCLOAK_ADMIN=admin',
      '-e',
      'KEYCLOAK_ADMIN_PASSWORD=admin',
      '-e',
      'KC_HTTP_ENABLED=true',
      '-e',
      'KC_HOSTNAME_STRICT=false',
      'quay.io/keycloak/keycloak:26.0',
      'start-dev',
    );
    startedContainers.push(keycloakName);
    const kcPort = docker('port', keycloakName, '8080/tcp').split(':').at(-1);
    const keycloakUrl = `http://127.0.0.1:${kcPort}`;
    const issuer = `${keycloakUrl}/realms/${realm}`;

    await until(
      async () =>
        (
          await fetch(
            `${keycloakUrl}/realms/master/.well-known/openid-configuration`,
            { signal: AbortSignal.timeout(2_000) },
          )
        ).ok,
      'Keycloak ready',
      120_000,
    );

    // Configure disposable realm + 6 users with real Keycloak tokens
    const adminLoginRes = await fetch(
      `${keycloakUrl}/realms/master/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: 'admin-cli',
          grant_type: 'password',
          username: 'admin',
          password: 'admin',
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    assert.equal(adminLoginRes.status, 200, 'Keycloak master admin login');
    const masterToken = (
      (await adminLoginRes.json()) as { access_token: string }
    ).access_token;

    const kcAdmin = async (
      urlPath: string,
      method: 'GET' | 'POST' = 'GET',
      body?: unknown,
    ) => {
      const res = await fetch(`${keycloakUrl}/admin/${urlPath}`, {
        method,
        headers: {
          authorization: `Bearer ${masterToken}`,
          'content-type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
      assert.ok(res.ok, `Keycloak admin ${method} ${urlPath}: ${res.status}`);
      return res;
    };

    const actorKeys: ActorKey[] = [
      'admin',
      'senior1',
      'senior2',
      'pm',
      'member',
      'member2',
    ];
    const fixture = JSON.parse(
      readFileSync(
        path.join(workspaceApps, 'w-identity/fixtures/pm-realm.json'),
        'utf8',
      ),
    );
    fixture.realm = realm;
    fixture.clients.find(
      (c: { clientId: string }) => c.clientId === 'pm-web',
    ).directAccessGrantsEnabled = true;

    for (const actor of actorKeys) {
      fixture.users.push({
        username: `e2e-${actor}`,
        enabled: true,
        emailVerified: true,
        email: `${actor}@example.invalid`,
        firstName: actor,
        lastName: 'NotificationE2E',
        credentials: [{ type: 'password', value: PASSWORD, temporary: false }],
      });
    }
    await kcAdmin('realms', 'POST', fixture);

    const users = {} as Record<ActorKey, StackActor>;
    for (const actor of actorKeys) {
      const accounts = (await (
        await kcAdmin(`realms/${realm}/users?username=e2e-${actor}&exact=true`)
      ).json()) as Array<{ id: string }>;
      assert.equal(accounts.length, 1, `Keycloak user e2e-${actor} exists`);

      const tokenRes = await fetch(
        `${keycloakUrl}/realms/${realm}/protocol/openid-connect/token`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: 'pm-web',
            grant_type: 'password',
            username: `e2e-${actor}`,
            password: PASSWORD,
          }),
          signal: AbortSignal.timeout(10_000),
        },
      );
      assert.equal(tokenRes.status, 200, `Keycloak JWT for ${actor}`);
      const tokenBody = (await tokenRes.json()) as { access_token: string };
      users[actor] = { id: accounts[0].id, token: tokenBody.access_token };
    }

    // 5. Centrifugo v6.10.5 (without --rm so Scenario 6 can stop & restart preserving port)
    centrifugoPort = await freePort();
    docker(
      'run',
      '--detach',
      '--name',
      centrifugoName,
      '--network',
      networkName,
      '--label',
      `ao.session=${label}`,
      '--publish',
      `127.0.0.1:${centrifugoPort}:8000`,
      '-e',
      'CENTRIFUGO_ENGINE_TYPE=redis',
      '-e',
      `CENTRIFUGO_ENGINE_REDIS_ADDRESS=redis://${redisName}:6379`,
      '-e',
      `CENTRIFUGO_HTTP_API_KEY=${centrifugoApiKey}`,
      '-e',
      `CENTRIFUGO_CLIENT_TOKEN_JWKS_PUBLIC_ENDPOINT=http://${keycloakName}:8080/realms/${realm}/protocol/openid-connect/certs`,
      '-e',
      `CENTRIFUGO_CLIENT_TOKEN_ISSUER=${issuer}`,
      '-e',
      'CENTRIFUGO_CLIENT_TOKEN_AUDIENCE=w-identity',
      '-e',
      'CENTRIFUGO_CLIENT_TOKEN_INSECURE_SKIP_JWKS_ENDPOINT_SAFETY_CHECK=true',
      '-e',
      'CENTRIFUGO_CHANNEL_WITHOUT_NAMESPACE_ALLOW_USER_LIMITED_CHANNELS=true',
      '-e',
      'CENTRIFUGO_CHANNEL_WITHOUT_NAMESPACE_HISTORY_SIZE=200',
      '-e',
      'CENTRIFUGO_CHANNEL_WITHOUT_NAMESPACE_HISTORY_TTL=300s',
      '-e',
      'CENTRIFUGO_CHANNEL_WITHOUT_NAMESPACE_FORCE_RECOVERY=true',
      '-e',
      'CENTRIFUGO_HEALTH_ENABLED=true',
      'centrifugo/centrifugo:v6.10.5',
    );
    startedContainers.push(centrifugoName);

    const centrifugoHttpBase = `http://127.0.0.1:${centrifugoPort}`;
    const centrifugoWsUrl = `ws://127.0.0.1:${centrifugoPort}/connection/websocket`;
    await until(
      async () =>
        (
          await fetch(`${centrifugoHttpBase}/health`, {
            signal: AbortSignal.timeout(1_500),
          })
        ).ok,
      'Centrifugo ready',
      30_000,
    );

    // 6. Real service-discovery
    const registryPort = await freePort();
    const registryUrl = `http://127.0.0.1:${registryPort}`;
    const spawnService = (
      name: string,
      env: Record<string, string>,
    ): ChildProcess => {
      const directory = path.join(workspaceApps, name);
      const child = spawn(process.execPath, [path.join(directory, 'dist/main.js')], {
        cwd: directory,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      outputs.set(name, '');
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (chunk) => {
          outputs.set(name, (outputs.get(name) + String(chunk)).slice(-12_000));
        });
      }
      return child;
    };

    const discoveryChild = spawnService('service-discovery', {
      PORT: String(registryPort),
      REGISTRY_LEASE_TTL_MS: '30000',
    });
    await until(async () => {
      assert.equal(
        discoveryChild.exitCode,
        null,
        `service-discovery exited: ${outputs.get('service-discovery')}`,
      );
      return (
        await fetch(`${registryUrl}/health`, {
          signal: AbortSignal.timeout(1_000),
        })
      ).ok;
    }, 'service-discovery ready', 20_000);

    // 7. Real backend workers
    const commonEnv: Record<string, string> = {
      NODE_ENV: 'test',
      HEALTH_HOST: '127.0.0.1',
      SERVICE_ADVERTISE_HOST: '127.0.0.1',
      REGISTRY_URL: registryUrl,
      MONGODB_URI: dbUri,
      APP_TIMEZONE: 'Asia/Ho_Chi_Minh',
      KEYCLOAK_URL: keycloakUrl,
      KEYCLOAK_REALM: realm,
      KEYCLOAK_ISSUER: issuer,
      KEYCLOAK_CLIENT_ID: 'identity-service',
      KEYCLOAK_CLIENT_SECRET: 'dev-identity-secret',
      RABBITMQ_URI: rabbitUri,
      RABBITMQ_EXCHANGE: exchange,
      RABBITMQ_RETRY_DELAYS_MS: 'none',
      USERS_COLLECTION: 'users',
      USERS_ID_FIELD: 'keycloakUserId',
      BOOTSTRAP_ADMIN_USER_ID: users.admin.id,
    };

    const startWorker = async (
      name: string,
      hostKey: string,
      extraEnv: Record<string, string>,
    ) => {
      const port = await freePort();
      const healthPort = await freePort();
      const child = spawnService(name, {
        ...commonEnv,
        PORT: String(port),
        HEALTH_PORT: String(healthPort),
        [hostKey]: '127.0.0.1',
        SERVICE_NAME: name,
        SERVICE_INSTANCE_ID: `${realm}-${name}`,
        ...extraEnv,
      });
      await until(async () => {
        assert.equal(
          child.exitCode,
          null,
          `${name} exited: ${outputs.get(name)}`,
        );
        return (
          await fetch(`http://127.0.0.1:${healthPort}/health/ready`, {
            signal: AbortSignal.timeout(1_000),
          })
        ).ok;
      }, `${name} ready (${outputs.get(name)})`, 30_000);
    };

    await startWorker('w-identity', 'IDENTITY_HOST', {
      RABBITMQ_QUEUE: identityQueue,
      RABBITMQ_DLX: `${identityQueue}.dlx`,
      RABBITMQ_DLQ: `${identityQueue}.dlq`,
    });
    await startWorker('w-authorization', 'AUTHORIZATION_HOST', {});
    await startWorker('w-resource-management', 'RESOURCE_HOST', {
      RABBITMQ_QUEUE: resourceQueue,
      RABBITMQ_DLX: `${resourceQueue}.dlx`,
      RABBITMQ_DLQ: `${resourceQueue}.dlq`,
      RABBITMQ_COMMAND_TARGETS: `w-manage-approval=${approvalQueue}`,
    });
    await startWorker('w-manage-approval', 'APPROVAL_HOST', {
      RABBITMQ_QUEUE: approvalQueue,
      RABBITMQ_DLX: `${approvalQueue}.dlx`,
      RABBITMQ_DLQ: `${approvalQueue}.dlq`,
    });
    await startWorker('w-notification', 'NOTIFICATION_HOST', {
      RABBITMQ_QUEUE: notificationQueue,
      RABBITMQ_DLX: `${notificationQueue}.dlx`,
      RABBITMQ_DLQ: `${notificationQueue}.dlq`,
      RABBITMQ_RETRY_DELAYS_MS: '200,400',
      NOTIFICATION_COLLECTION: 'notifications',
      NOTIFICATION_TEMPLATES_PATH: templatesPath,
      NOTIFICATION_RULES_PATH: rulesPath,
      AUTHORIZATION_SERVICE: 'w-authorization',
      PERMISSION_LIST_PATTERN: 'authorization.users.listByPermission',
      CENTRIFUGO_API_URL: `${centrifugoHttpBase}/api`,
      CENTRIFUGO_API_KEY: centrifugoApiKey,
      CENTRIFUGO_CHANNEL_PREFIX: '#',
      CENTRIFUGO_TIMEOUT_MS: '1500',
      CENTRIFUGO_MAX_RETRIES: '1',
      CENTRIFUGO_RETRY_DELAY_MS: '100',
    });

    await until(async () => {
      const snapRes = await fetch(`${registryUrl}/v1/snapshot`);
      if (!snapRes.ok) return false;
      const text = JSON.stringify(await snapRes.json());
      return (
        text.includes('w-identity') &&
        text.includes('w-authorization') &&
        text.includes('w-resource-management') &&
        text.includes('w-manage-approval') &&
        text.includes('w-notification')
      );
    }, 'all workers registered in service-discovery', 20_000);

    // 8. Bind the 6 plan routing keys manually onto queue w-notification (operator simulation)
    amqpConn = await amqp.connect(rabbitUri);
    amqpConn.on('error', () => undefined);
    amqpChannel = await amqpConn.createConfirmChannel();
    amqpChannel.on('error', () => undefined);
    await amqpChannel.assertExchange(exchange, 'topic', { durable: true });
    await amqpChannel.checkQueue(notificationQueue);
    for (const routingKey of PLAN_ROUTING_KEYS) {
      await amqpChannel.bindQueue(notificationQueue, exchange, routingKey);
    }

    mongoConn = await createConnection(dbUri).asPromise();
    const notificationsCol = mongoConn.db!.collection('notifications');
    const outboxCol = mongoConn.db!.collection('event_outbox');
    const inboxCol = mongoConn.db!.collection(INBOX_COLLECTION);

    // 9. Real api-gateway
    const { buildGateway } = gatewayRequire('./dist/gateway/bootstrap.js');
    const { createGatewayApp } = gatewayRequire('./dist/create-app.js');
    gatewayRuntime = await buildGateway({
      project: 'identity',
      auth: { issuer, audience: 'w-identity' },
      authz: { cacheTtlMs: 1, cacheMaxEntries: 100 },
      specPath: path.join(workspaceApps, 'api-gateway/specs/identity/openapi.yml'),
      specsDir: path.join(workspaceApps, 'api-gateway/specs'),
      discovery: { url: registryUrl, pollIntervalMs: 100 },
      rpcTimeoutMs: 10_000,
      bodyLimit: 1_048_576,
      failoverMaxAttempts: 1,
      port: 0,
    });
    for (const operation of [
      'identity.me.get',
      'authorization.access.resolve',
      'resource.projects.list',
      'approval.inbox.list',
      'notification.list',
      'notification.unreadCount',
      'notification.markRead',
      'notification.markAllRead',
      'notification.delete',
      'notification.deleteAll',
    ]) {
      await until(
        async () => (await gatewayRuntime.discovery.resolve(operation)).length === 1,
        `gateway discovery for ${operation}`,
        20_000,
      );
    }
    gatewayHttp = await createGatewayApp(gatewayRuntime);
    await gatewayHttp.init();

    const httpRequest = async <T = any>(
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      url: string,
      actor: ActorKey | undefined,
      payload?: unknown,
    ): Promise<{ statusCode: number; body: T }> => {
      const res = await gatewayHttp.inject({
        method,
        url,
        headers: {
          ...(actor ? { authorization: `Bearer ${users[actor].token}` } : {}),
          'x-request-id': randomUUID(),
        },
        ...(payload === undefined ? {} : { payload }),
      });
      const body =
        res.statusCode === 204 || !res.body ? (undefined as T) : (res.json() as T);
      return { statusCode: res.statusCode, body };
    };

    // Assign roles & hydrate users profiles through real HTTP gateway
    for (const senior of ['senior1', 'senior2'] as const) {
      const roleRes = await httpRequest(
        'PUT',
        `/users/${users[senior].id}/role`,
        'admin',
        { roleKey: 'senior-manager' },
      );
      assert.equal(roleRes.statusCode, 200, `Assign senior-manager to ${senior}`);
    }
    for (const memberActor of ['pm', 'member', 'member2'] as const) {
      const roleRes = await httpRequest(
        'PUT',
        `/users/${users[memberActor].id}/role`,
        'admin',
        { roleKey: 'member' },
      );
      assert.equal(roleRes.statusCode, 200, `Assign member to ${memberActor}`);
    }
    for (const actor of actorKeys) {
      const meRes = await httpRequest('GET', '/me', actor);
      assert.equal(meRes.statusCode, 200, `Hydrate /me for ${actor}`);
    }

    const openClient = async (actor: ActorKey): Promise<CentrifugoTestClient> => {
      const client = new CentrifugoTestClient(centrifugoWsUrl);
      openClients.push(client);
      await client.connect(users[actor].token);
      return client;
    };

    const stopCentrifugo = async (): Promise<void> => {
      docker('stop', '-t', '2', centrifugoName);
    };

    const startCentrifugo = async (): Promise<void> => {
      docker('start', centrifugoName);
      await until(
        async () =>
          (
            await fetch(`${centrifugoHttpBase}/health`, {
              signal: AbortSignal.timeout(1_500),
            })
          ).ok,
        'Centrifugo restarted',
        30_000,
      );
    };

    const publishRawEvent = async (
      routingKey: string,
      envelope: Record<string, unknown>,
    ): Promise<void> => {
      amqpChannel!.publish(
        exchange,
        routingKey,
        Buffer.from(
          JSON.stringify({ pattern: routingKey, data: envelope }),
          'utf8',
        ),
        {
          persistent: true,
          contentType: 'application/json',
          messageId: String(envelope.id),
          correlationId: String(envelope.correlationId),
          headers: {
            'x-rmq-event': 1,
            [EVENT_VERSION_HEADER]: 1,
          },
        },
      );
      await amqpChannel!.waitForConfirms();
    };

    const getNotificationDlqCount = async (): Promise<number> => {
      const info = await amqpChannel!.checkQueue(`${notificationQueue}.dlq`);
      return info.messageCount;
    };

    return {
      users,
      exchange,
      notificationQueue,
      mongoConn,
      notificationsCol,
      outboxCol,
      inboxCol,
      httpRequest,
      openClient,
      stopCentrifugo,
      startCentrifugo,
      publishRawEvent,
      getNotificationDlqCount,
      close,
    };
  } catch (error) {
    const diagnostics = [...outputs]
      .map(([name, output]) => `--- ${name} ---\n${output}`)
      .join('\n');
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Notification E2E setup failed\n${diagnostics}`,
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Notification E2E setup failed: ${message}\n${diagnostics}`, {
      cause: error,
    });
  }
}
