import { createAllTestIndexes } from '../../../index-fixtures';
import { dashboardTestIndexes } from '../../../../apps/w-dashboard/test/index-specs';
import assert from 'node:assert/strict';
import { createDefaultTypes, type WithDefaultType } from '../../../resource-e2e/test/helpers/default-types';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import * as amqp from 'amqplib';
import { createConnection, type Connection } from 'mongoose';
import { INBOX_COLLECTION, OUTBOX_COLLECTION } from '@lib-infrastructure/events';
import {
  acquireTestInfra,
  type TestInfraScope,
} from '@lib-infrastructure/jest-preset/test-infra';
import { startFakeJwks, type FakeJwks } from '@lib-infrastructure/keycloak/testing';
import { EVENT_VERSION_HEADER } from '@lib-infrastructure/rabbitmq';
import { startKeycloakAdminDouble } from '../../../resource-e2e/test/helpers/keycloak-admin-double';
import { DashboardCentrifugoClient } from './centrifugo-client';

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

export const DASHBOARD_ROUTING_KEYS = [
  'project_type.created',
  'project_type.updated',
  'project_type.activated',
  'project_type.deactivated',
  'task_type.created',
  'task_type.updated',
  'task_type.activated',
  'task_type.deactivated',
  'project.created',
  'project.updated',
  'project.archived',
  'project.restored',
  'project.deleted',
  'project.member_added',
  'project.member_removed',
  'project.manager_changed',
  'project.budget_changed',
  'project.submitted',
  'project.review_approved',
  'project.review_rejected',
  'task.created',
  'task.status_changed',
  'task.assigned',
  'task.assignee_changed',
  'task.review_requested',
  'task.completed',
  'task.deleted',
  'task.type_changed',
  'time_entry.created',
  'time_entry.updated',
  'time_entry.deleted',
  'timesheet.submitted',
  'timesheet.approved',
  'timesheet.rejected',
  'approval_request.created',
  'approval_request.approved',
  'approval_request.rejected',
  'user.created',
  'user.status_changed',
  'user.profile_updated',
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

export interface DashboardE2EStack {
  readonly users: Record<ActorKey, StackActor>;
  userChannel(userId: string): string;
  readonly exchange: string;
  readonly dashboardQueue: string;
  readonly mongoConn: Connection;
  readonly projectsCol: DbCollection;
  readonly activitiesCol: DbCollection;
  readonly outboxCol: DbCollection;
  readonly inboxCol: DbCollection;
  httpRequest<T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    actor: ActorKey | undefined,
    body?: unknown,
  ): Promise<{ statusCode: number; body: T }>;
  openClient(actor: ActorKey): Promise<DashboardCentrifugoClient>;
  publishRawEvent(
    routingKey: string,
    envelope: Record<string, unknown>,
  ): Promise<void>;
  restartDashboardWithEmptyReadModel(): Promise<void>;
  close(): Promise<void>;
}

export async function startDashboardE2EStack(): Promise<DashboardE2EStack> {
  const repoRoot = path.resolve(__dirname, '../../../..');
  const workspaceApps = path.join(repoRoot, 'apps');
  const precheckConfigPath = path.join(
    repoRoot,
    'config/w-manage-approval/precheck.json',
  );
  const gatewayRequire = createRequire(
    path.join(workspaceApps, 'api-gateway/package.json'),
  );

  const suffix = randomUUID().slice(0, 8);
  const realm = `pm-db-${suffix}`;
  const exchange = `${realm}.events`;
  const identityQueue = `w-identity.${suffix}`;
  const resourceQueue = `w-resource-management.${suffix}`;
  const approvalQueue = `w-manage-approval.${suffix}`;
  const activityQueue = `w-activity-log.${suffix}`;
  const dashboardQueue = `w-dashboard.${suffix}`;
  const rowsCollection = `dashboard_rows_${suffix}`;
  const stagingCollection = `dashboard_staging_${suffix}`;
  const controlCollection = `dashboard_control_${suffix}`;
  const journalCollection = `dashboard_journal_${suffix}`;
  const children: ChildProcess[] = [];
  const outputs = new Map<string, string>();
  const openClients: DashboardCentrifugoClient[] = [];

  let infra: TestInfraScope | undefined;
  let auth: FakeJwks | undefined;
  let directory: Awaited<ReturnType<typeof startKeycloakAdminDouble>> | undefined;
  let mongoConn: Connection | undefined;
  let amqpConn: amqp.ChannelModel | undefined;
  let amqpChannel: amqp.ConfirmChannel | undefined;
  let gatewayRuntime: any;
  let gatewayHttp: any;
  let dashboardProc: ChildProcess | undefined;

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
    await safe('directory.close', async () => directory?.close());
    await safe('infra.cleanup', async () => infra?.cleanup());
    await safe('auth.close', async () => auth?.close());
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Dashboard E2E cleanup failed');
    }
  }

  try {
    auth = await startFakeJwks({ host: '0.0.0.0', realm });
    const dockerJwks = new URL(auth.jwksUrl);
    dockerJwks.hostname = 'host.docker.internal';
    infra = await acquireTestInfra({
      project: 'dashboard-e2e',
      suite: 'full-stack',
      services: ['mongo', 'rabbitmq', 'centrifugo'],
      centrifugo: {
        jwksUrl: dockerJwks.toString(),
        issuer: auth.issuer,
        audience: 'w-identity',
      },
    });
    const dbUri = infra.mongo!.uri;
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
      username: `e2e-${actor}`,
      enabled: true,
      emailVerified: true,
      email: `${actor}@example.invalid`,
      firstName: actor,
      lastName: 'DashboardE2E',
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

    const centrifugoHttpBase = infra.centrifugo!.httpUrl;
    const centrifugoWsUrl = infra.centrifugo!.wsUrl;
    const centrifugoApiKey = infra.centrifugo!.apiKey;
    const channelPrefix = '#';

    const registryPort = await freePort();
    const registryUrl = `http://127.0.0.1:${registryPort}`;
    const spawnService = (
      name: string,
      env: Record<string, string>,
    ): ChildProcess => {
      const directoryPath = path.join(workspaceApps, name);
      const child = spawn(
        process.execPath,
        [path.join(directoryPath, 'dist/main.js')],
        {
          cwd: directoryPath,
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

    // Services create no indexes (w-index-generator does); the stack creates the ones its scenarios rely on.
    await createAllTestIndexes(
      dbUri,
      dashboardTestIndexes({
        rows: rowsCollection,
        staging: stagingCollection,
        journal: journalCollection,
      }),
    );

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
    ): Promise<{ child: ChildProcess; port: number }> => {
      const port = await freePort();
      const healthPort = await freePort();
      const child = spawnService(name, {
        ...commonEnv,
        PORT: String(port),
        HEALTH_PORT: String(healthPort),
        [hostKey]: '127.0.0.1',
        SERVICE_NAME: name,
        SERVICE_INSTANCE_ID: `${realm}-${name}-${port}`,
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
      return { child, port };
    };

    const dashboardEnv: Record<string, string> = {
      RABBITMQ_QUEUE: dashboardQueue,
      RABBITMQ_DLX: `${dashboardQueue}.dlx`,
      RABBITMQ_DLQ: `${dashboardQueue}.dlq`,
      DASHBOARD_ROWS_COLLECTION: rowsCollection,
      DASHBOARD_STAGING_COLLECTION: stagingCollection,
      DASHBOARD_CONTROL_COLLECTION: controlCollection,
      DASHBOARD_JOURNAL_COLLECTION: journalCollection,
      DASHBOARD_BUDGET_WARN_RATIO: '0.8',
      DASHBOARD_RECONCILE_CRON: '0 2 * * *',
      DASHBOARD_RECONCILE_ENABLED: 'true',
      DASHBOARD_RECONCILE_LEASE_MS: '120000',
      DASHBOARD_TIMEZONE: 'Asia/Ho_Chi_Minh',
      DASHBOARD_RESOURCE_SERVICE: 'w-resource-management',
      DASHBOARD_IDENTITY_SERVICE: 'w-identity',
      DASHBOARD_APPROVAL_SERVICE: 'w-manage-approval',
      DASHBOARD_ACTIVITY_SERVICE: 'w-activity-log',
      AUTHORIZATION_SERVICE: 'w-authorization',
      PERMISSION_LIST_PATTERN: 'authorization.users.listByPermission',
      CENTRIFUGO_API_URL: `${centrifugoHttpBase}/api`,
      CENTRIFUGO_API_KEY: centrifugoApiKey,
      CENTRIFUGO_CHANNEL_PREFIX: channelPrefix,
      DASHBOARD_REALTIME_DEBOUNCE_MS: '2000',
    };

    await startWorker('w-identity', 'IDENTITY_HOST', {
      RABBITMQ_QUEUE: identityQueue,
      RABBITMQ_DLX: `${identityQueue}.dlx`,
      RABBITMQ_DLQ: `${identityQueue}.dlq`,
      DASHBOARD_SNAPSHOT_CALLERS: 'system:w-dashboard',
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
      DASHBOARD_SNAPSHOT_CALLERS: 'system:w-dashboard',
    });
    await startWorker('w-manage-approval', 'APPROVAL_HOST', {
      RABBITMQ_QUEUE: approvalQueue,
      RABBITMQ_DLX: `${approvalQueue}.dlx`,
      RABBITMQ_DLQ: `${approvalQueue}.dlq`,
      APPROVAL_PRECHECK_CONFIG: precheckConfigPath,
      APPROVAL_STATUS_CALLERS: 'system:w-resource-management',
      APPROVAL_PENDING_CALLERS: 'system:w-dashboard',
    });
    await startWorker('w-activity-log', 'ACTIVITY_LOG_HOST', {
      RABBITMQ_QUEUE: activityQueue,
      RABBITMQ_DLX: `${activityQueue}.dlx`,
      RABBITMQ_DLQ: `${activityQueue}.dlq`,
      ACTIVITY_SYSTEM_CALLERS: 'system:w-dashboard',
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
        text.includes('w-activity-log')
      );
    }, 'source workers registered in service-discovery', 20_000);

    ({ child: dashboardProc } = await startWorker(
      'w-dashboard',
      'DASHBOARD_HOST',
      dashboardEnv,
    ));

    await until(async () => {
      const snapRes = await fetch(`${registryUrl}/v1/snapshot`);
      if (!snapRes.ok) return false;
      const text = JSON.stringify(await snapRes.json());
      return text.includes('w-dashboard');
    }, 'w-dashboard registered in service-discovery', 20_000);

    amqpConn = await amqp.connect(rabbitUri);
    amqpConn.on('error', () => undefined);
    amqpChannel = await amqpConn.createConfirmChannel();
    amqpChannel.on('error', () => undefined);
    await amqpChannel.assertExchange(exchange, 'topic', { durable: true });
    await amqpChannel.checkQueue(activityQueue);
    await amqpChannel.bindQueue(activityQueue, exchange, '#');
    await amqpChannel.checkQueue(dashboardQueue);
    for (const routingKey of DASHBOARD_ROUTING_KEYS) {
      await amqpChannel.bindQueue(dashboardQueue, exchange, routingKey);
    }

    mongoConn = await createConnection(dbUri).asPromise();
    const projectsCol = mongoConn.db!.collection('projects');
    const activitiesCol = mongoConn.db!.collection('activity_logs');
    const outboxCol = mongoConn.db!.collection(OUTBOX_COLLECTION);
    const inboxCol = mongoConn.db!.collection(INBOX_COLLECTION);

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
      'activity.list',
      'dashboard.me',
      'dashboard.projects.list',
      'dashboard.projects.get',
      'dashboard.company',
      'dashboard.admin',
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
        ...(payload === undefined ? {} : { payload: withType(method, url, payload) }),
      });
      const body =
        res.statusCode === 204 || !res.body ? (undefined as T) : (res.json() as T);
      return { statusCode: res.statusCode, body };
    };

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
    withType = await createDefaultTypes((url, body) =>
      httpRequest('POST', url, 'admin', body),
    );

    const openClient = async (
      actor: ActorKey,
    ): Promise<DashboardCentrifugoClient> => {
      const client = new DashboardCentrifugoClient(centrifugoWsUrl);
      openClients.push(client);
      await client.connect(users[actor].token);
      return client;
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

    const restartDashboardWithEmptyReadModel = async (): Promise<void> => {
      if (dashboardProc) {
        await stopChild(dashboardProc);
        const idx = children.indexOf(dashboardProc);
        if (idx >= 0) children.splice(idx, 1);
      }
      await Promise.all([
        mongoConn!.db!.collection(rowsCollection).deleteMany({}),
        mongoConn!.db!.collection(stagingCollection).deleteMany({}),
        mongoConn!.db!.collection(controlCollection).deleteMany({}),
        mongoConn!.db!.collection(journalCollection).deleteMany({}),
        inboxCol.deleteMany({ consumer: { $in: ['w-dashboard', dashboardQueue] } }),
      ]);
      const restarted = await startWorker(
        'w-dashboard',
        'DASHBOARD_HOST',
        dashboardEnv,
      );
      dashboardProc = restarted.child;
      await until(async () => {
        const instances = await gatewayRuntime.discovery.resolve('dashboard.me');
        return instances.some(
          (inst: { port: number }) => inst.port === restarted.port,
        );
      }, 'restarted w-dashboard discovery');
    };

    return {
      users,
      userChannel: (userId) =>
        infra!.centrifugo!.trackChannel(`${channelPrefix}${userId}`),
      exchange,
      dashboardQueue,
      mongoConn,
      projectsCol,
      activitiesCol,
      outboxCol,
      inboxCol,
      httpRequest,
      openClient,
      publishRawEvent,
      restartDashboardWithEmptyReadModel,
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
        `Dashboard E2E setup failed\n${diagnostics}`,
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Dashboard E2E setup failed: ${message}\n${diagnostics}`, {
      cause: error,
    });
  }
}
