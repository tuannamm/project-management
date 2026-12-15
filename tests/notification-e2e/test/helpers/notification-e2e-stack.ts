import { createAllTestIndexes } from '../../../index-fixtures';
import assert from 'node:assert/strict';
import {
  createDefaultTypes,
  type WithDefaultType,
} from '../../../resource-e2e/test/helpers/default-types';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import * as amqp from 'amqplib';
import { createConnection, type Connection } from 'mongoose';
import {
  acquireTestInfra,
  type TestInfraScope,
} from '@lib-infrastructure/jest-preset/test-infra';
import {
  startFakeJwks,
  type FakeJwks,
} from '@lib-infrastructure/keycloak/testing';
import { startKeycloakAdminDouble } from '../../../resource-e2e/test/helpers/keycloak-admin-double';
import { createCentrifugoFaultProxy } from './centrifugo-fault-proxy';
import { INBOX_COLLECTION } from '@lib-infrastructure/events';
import { EVENT_VERSION_HEADER } from '@lib-infrastructure/rabbitmq';
import { CentrifugoTestClient } from 'w-notification/testing';

export type ActorKey =
  'admin' | 'senior1' | 'senior2' | 'pm' | 'member' | 'member2';

export interface StackActor {
  readonly id: string;
  readonly token: string;
}

export const PLAN_ROUTING_KEYS = [
  'approval_request.created',
  'approval_request.approved',
  'approval_request.rejected',
  'approval_request.step_advanced',
  'approval_request.changes_requested',
  'approval_request.withdrawn',
  'approval_request.reminder_due',
  'approval_request.escalated',
  'task.assigned',
  'task.comment_added',
  'task.due_soon',
  'project.member_added',
  'project.manager_changed',
  'project.submitted',
  'project.review_approved',
  'project.review_rejected',
  'export.completed',
  'export.failed',
] as const;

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
    Promise<T | false | null | undefined> | T | false | null | undefined,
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

export type DbCollection = ReturnType<
  NonNullable<Connection['db']>['collection']
>;

export interface NotificationE2EStack {
  readonly users: Record<ActorKey, StackActor>;
  userChannel(userId: string): string;
  readonly exchange: string;
  readonly notificationQueue: string;
  readonly mongoConn: Connection;
  readonly notificationsCol: DbCollection;
  readonly outboxCol: DbCollection;
  readonly inboxCol: DbCollection;
  publishExportCommand(pattern: string, data: Record<string, unknown>): Promise<void>;
  cleanupFiles(): Promise<void>;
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

export async function startNotificationE2EStack(withExports = false): Promise<NotificationE2EStack> {
  const repoRoot = path.resolve(__dirname, '../../../..');
  const workspaceApps = path.join(repoRoot, 'apps');
  const precheckConfigPath = path.join(
    repoRoot,
    'config/w-manage-approval/precheck.json',
  );
  const rulesPath = path.join(repoRoot, 'config/w-notification/rules.json');
  const templatesPath = path.join(
    repoRoot,
    'config/w-notification/templates.json',
  );
  const gatewayRequire = createRequire(
    path.join(workspaceApps, 'api-gateway/package.json'),
  );

  const suffix = randomUUID().slice(0, 8);
  const realm = `pm-n5b-${suffix}`;
  const exchange = 'pm.events';
  const notificationQueue = 'w-notification';
  const resourceQueue = `w-resource-management.${suffix}`;
  const approvalQueue = `w-manage-approval.${suffix}`;
  const identityQueue = `w-identity.${suffix}`;
  const children: ChildProcess[] = [];
  const outputs = new Map<string, string>();
  const openClients: CentrifugoTestClient[] = [];

  let infra: TestInfraScope | undefined;
  let auth: FakeJwks | undefined;
  let directory:
    Awaited<ReturnType<typeof startKeycloakAdminDouble>> | undefined;
  let centrifugoProxy:
    Awaited<ReturnType<typeof createCentrifugoFaultProxy>> | undefined;
  let mongoConn: Connection | undefined;
  let amqpConn: amqp.ChannelModel | undefined;
  let amqpChannel: amqp.ConfirmChannel | undefined;
  let gatewayRuntime: any;
  let gatewayHttp: any;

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
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          await amqpChannel?.close().catch(() => undefined);
          await amqpConn?.close().catch(() => undefined);
        })(),
        new Promise<void>((resolve) => {
          closeTimer = setTimeout(resolve, 2_000);
        }),
      ]);
    } finally {
      clearTimeout(closeTimer);
    }
    if (mongoConn) {
      await mongoConn.close().catch(() => undefined);
    }
    await safe('centrifugoProxy.close', async () => centrifugoProxy?.close());
    await safe('directory.close', async () => directory?.close());
    await safe('infra.cleanup', async () => infra?.cleanup());
    await safe('auth.close', async () => auth?.close());
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Notification E2E cleanup failed');
    }
  }

  try {
    auth = await startFakeJwks({ host: '0.0.0.0', realm });
    const dockerJwks = new URL(auth.jwksUrl);
    dockerJwks.hostname = 'host.docker.internal';
    infra = await acquireTestInfra({
      project: 'notification-e2e',
      suite: 'full-stack',
      services: withExports ? ['mongo', 'rabbitmq', 'centrifugo', 'minio'] : ['mongo', 'rabbitmq', 'centrifugo'],
      centrifugo: {
        jwksUrl: dockerJwks.toString(),
        issuer: auth.issuer,
        audience: 'w-identity',
      },
    });
    const dbUri = infra.mongo!.uri;
    // Services create no indexes (w-index-generator does); the stack creates the ones its scenarios rely on.
    await createAllTestIndexes(dbUri);
    const rabbitUri = infra.rabbitmq!.uri;
    const issuer = auth.issuer;
    const actorKeys: ActorKey[] = [
      'admin',
      'senior1',
      'senior2',
      'pm',
      'member',
      'member2',
    ];
    const seed = actorKeys.map((actor) => ({
      id: randomUUID(),
      username: `${withExports ? 'dx' : 'e2e'}-${actor}`,
      enabled: true,
      emailVerified: true,
      email: `${withExports ? 'dx-' : ''}${actor}@example.invalid`,
      firstName: actor,
      lastName: 'NotificationE2E',
    }));
    directory = await startKeycloakAdminDouble(realm, seed);
    const keycloakUrl = directory.url;
    const users = {} as Record<ActorKey, StackActor>;
    for (const [index, actor] of actorKeys.entries()) {
      users[actor] = {
        id: seed[index].id,
        token: auth.signToken({ sub: seed[index].id }),
      };
    }
    // The proxy isolates the outage/recovery scenario from other suites.
    centrifugoProxy = await createCentrifugoFaultProxy(
      infra.centrifugo!.httpUrl,
    );
    const centrifugoHttpBase = centrifugoProxy.httpUrl;
    const centrifugoWsUrl = centrifugoProxy.wsUrl;
    const centrifugoApiKey = infra.centrifugo!.apiKey;
    // Notification accepts # or namespace:#; this engine is private to this scope.
    const channelPrefix = '#';

    // 6. Real service-discovery
    const registryPort = await freePort();
    const registryUrl = `http://127.0.0.1:${registryPort}`;
    const spawnService = (
      name: string,
      env: Record<string, string>,
    ): ChildProcess => {
      const directory = path.join(workspaceApps, name);
      const child = spawn(
        process.execPath,
        [path.join(directory, 'dist/main.js')],
        {
          cwd: directory,
          env: { ...process.env, ...env },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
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
    await until(
      async () => {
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
      },
      'service-discovery ready',
      20_000,
    );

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
      await until(
        async () => {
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
        },
        `${name} ready (${outputs.get(name)})`,
        30_000,
      );
      return child;
    };

    await startWorker('w-identity', 'IDENTITY_HOST', {
      RABBITMQ_QUEUE: identityQueue,
      RABBITMQ_DLX: `${identityQueue}.dlx`,
      RABBITMQ_DLQ: `${identityQueue}.dlq`,
    });
    await startWorker('w-authorization', 'AUTHORIZATION_HOST', {
      RABBITMQ_QUEUE: `${realm}-authorization`,
      RABBITMQ_DLX: `${realm}-authorization.dlx`,
      RABBITMQ_DLQ: `${realm}-authorization.dlq`,
    });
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
      APPROVAL_PRECHECK_CONFIG: precheckConfigPath,
      APPROVAL_STATUS_CALLERS: 'system:w-resource-management',
    });
    await startWorker('w-notification', 'NOTIFICATION_HOST', {
      RABBITMQ_QUEUE: notificationQueue,
      RABBITMQ_DLX: `${notificationQueue}.dlx`,
      RABBITMQ_DLQ: `${notificationQueue}.dlq`,
      RABBITMQ_RETRY_DELAYS_MS: '200,400',
      NOTIFICATION_COLLECTION: 'notifications',
      NOTIFICATION_LOCALES: 'vi,en',
      NOTIFICATION_TEMPLATES_PATH: templatesPath,
      NOTIFICATION_RULES_PATH: rulesPath,
      AUTHORIZATION_SERVICE: 'w-authorization',
      PERMISSION_LIST_PATTERN: 'authorization.users.listByPermission',
      CENTRIFUGO_API_URL: `${centrifugoHttpBase}/api`,
      CENTRIFUGO_API_KEY: centrifugoApiKey,
      CENTRIFUGO_CHANNEL_PREFIX: channelPrefix,
      CENTRIFUGO_TIMEOUT_MS: '1500',
      CENTRIFUGO_MAX_RETRIES: '1',
      CENTRIFUGO_RETRY_DELAY_MS: '100',
    });

    if (withExports) {
      const minio = infra.minio!;
      await startWorker('w-file-management', 'FILE_MANAGEMENT_HOST', {
        RABBITMQ_QUEUE: 'w-file-management',
        FILE_BUCKET: minio.bucket, FILE_MAX_SIZE_BYTES: '26214400',
        FILE_MAX_FILES_PER_OWNER: '50',
        FILE_ALLOWED_MIME_TYPES: 'text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        FILE_INLINE_MIME_TYPES: 'text/csv', FILE_OWNER_DELETED_EVENTS: 'task.deleted=task:taskId',
        MINIO_ENDPOINT: minio.endpoint, MINIO_PUBLIC_URL: minio.endpoint,
        MINIO_ACCESS_KEY: minio.accessKey, MINIO_SECRET_KEY: minio.secretKey, MINIO_REGION: minio.region,
      });
      await startWorker('w-data-export', 'DATA_EXPORT_HOST', {
        RABBITMQ_QUEUE: 'w-data-export',
      });
      await startWorker('w-activity-log', 'ACTIVITY_LOG_HOST', { RABBITMQ_QUEUE: 'w-activity-log' });
      await startWorker('w-dashboard', 'DASHBOARD_HOST', {
        RABBITMQ_QUEUE: 'w-dashboard', DASHBOARD_RECONCILE_ENABLED: 'false',
        CENTRIFUGO_API_URL: `${centrifugoHttpBase}/api`, CENTRIFUGO_API_KEY: centrifugoApiKey,
      });
    }

    await until(
      async () => {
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
      },
      'all workers registered in service-discovery',
      20_000,
    );

    // 8. Bind the plan routing keys manually onto queue w-notification (operator simulation)
    amqpConn = await amqp.connect(rabbitUri);
    amqpConn.on('error', () => undefined);
    amqpChannel = await amqpConn.createConfirmChannel();
    amqpChannel.on('error', () => undefined);
    await amqpChannel.assertExchange(exchange, 'topic', { durable: true });
    await amqpChannel.checkQueue(notificationQueue);
    for (const routingKey of PLAN_ROUTING_KEYS) {
      await amqpChannel.bindQueue(notificationQueue, exchange, routingKey);
    }
    if (withExports) {
      await amqpChannel.bindQueue('w-activity-log', exchange, '#');
      await amqpChannel.bindQueue('w-dashboard', exchange, '#');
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
      specPath: path.join(
        workspaceApps,
        'api-gateway/specs/identity/openapi.yml',
      ),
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
      ...(withExports ? ['export.create', 'activity.list', 'dashboard.projects.list'] : []),
    ]) {
      await until(
        async () =>
          (await gatewayRuntime.discovery.resolve(operation)).length === 1,
        `gateway discovery for ${operation}`,
        20_000,
      );
    }
    gatewayHttp = await createGatewayApp(gatewayRuntime);
    await gatewayHttp.init();

    let withType: WithDefaultType = (_method, _url, body) => body;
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
        ...(payload === undefined
          ? {}
          : { payload: withType(method, url, payload) }),
      });
      const body =
        res.statusCode === 204 || !res.body
          ? (undefined as T)
          : (res.json() as T);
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
      assert.equal(
        roleRes.statusCode,
        200,
        `Assign senior-manager to ${senior}`,
      );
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
    withType = await createDefaultTypes((url, body) =>
      httpRequest('POST', url, 'admin', withExports ? { ...body, code: 'DX_DEFAULT', name: 'dx-default' } : body),
    );

    const openClient = async (
      actor: ActorKey,
    ): Promise<CentrifugoTestClient> => {
      const client = new CentrifugoTestClient(centrifugoWsUrl);
      openClients.push(client);
      await client.connect(users[actor].token);
      return client;
    };

    const stopCentrifugo = async (): Promise<void> => {
      centrifugoProxy!.setAvailable(false);
    };

    const startCentrifugo = async (): Promise<void> => {
      centrifugoProxy!.setAvailable(true);
      await until(
        async () => (await fetch(`${centrifugoHttpBase}/health`)).ok,
        'Centrifugo reachable',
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
      publishExportCommand: async (pattern, data) => {
        const envelope = { id: randomUUID(), source: 'dx-e2e', version: 1, actor: { type: 'system', id: 'dx-e2e' }, occurredAt: new Date().toISOString(), correlationId: 'dx-e2e', pattern, target: 'w-data-export', data };
        amqpChannel!.sendToQueue('w-data-export', Buffer.from(JSON.stringify({ pattern, data: envelope })), { persistent: true, headers: { 'x-rmq-command': 1, 'x-command-version': 1 } });
        await amqpChannel!.waitForConfirms();
      },
      cleanupFiles: async () => {
        const pattern = 'file.cleanup';
        const envelope = { id: randomUUID(), source: 'dx-e2e', version: 1, actor: { type: 'system', id: 'dx-e2e' }, occurredAt: new Date().toISOString(), correlationId: 'dx-e2e', pattern, target: 'w-file-management', data: { runId: 'dx-e2e', scheduledAt: new Date().toISOString(), timezone: 'Asia/Ho_Chi_Minh' } };
        amqpChannel!.sendToQueue('w-file-management', Buffer.from(JSON.stringify({ pattern, data: envelope })), { persistent: true, headers: { 'x-rmq-command': 1, 'x-command-version': 1 } });
        await amqpChannel!.waitForConfirms();
      },
      users,
      userChannel: (userId) =>
        infra!.centrifugo!.trackChannel(`${channelPrefix}${userId}`),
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
    throw new Error(
      `Notification E2E setup failed: ${message}\n${diagnostics}`,
      {
        cause: error,
      },
    );
  }
}
