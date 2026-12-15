import { createAllTestIndexes } from '../../index-fixtures';
import { MANAGE_APPROVAL_TEST_INDEXES } from '../../../apps/w-manage-approval/test/index-specs';
import 'reflect-metadata';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import * as path from 'node:path';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { CqrsModule } from '@nestjs/cqrs';
import * as amqp from 'amqplib';
import { createConnection, type Collection, type Connection } from 'mongoose';
import { DatabaseModule } from '@lib-infrastructure/database';
import {
  acquireTestInfra,
  type TestInfraScope,
} from '@lib-infrastructure/jest-preset/test-infra';
import {
  startFakeJwks,
  type FakeJwks,
} from '@lib-infrastructure/keycloak/testing';
import {
  BaseCommand,
  CommandPublishModule,
  EventPublishModule,
  INBOX_COLLECTION,
  OutgoingCommand,
  resetDecoratedIntegrationEvents,
  resetDecoratedOutgoingCommands,
  type CommandEnvelope,
  type EventEnvelope,
} from '@lib-infrastructure/events';
import type { Page } from '@lib-infrastructure/pagination';
import {
  RabbitMQModule,
  RabbitMQService,
  type RmqCommand,
} from '@lib-infrastructure/rabbitmq';
import type { ApprovalRequestView } from '../../../apps/w-manage-approval/src/domain/models/approval-request';
import { CreateApprovalRequestData, UpdateParticipantsData } from '../../../apps/w-manage-approval/src/presentation/commands/dto/approval-commands.dto';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function until<T>(
  fn: () =>
    | Promise<T | false | null | undefined>
    | T
    | false
    | null
    | undefined,
  timeoutMs = 20_000,
  label = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) {
      lastErr = error;
    }
    await delay(50);
  }
  const detail =
    lastErr instanceof Error ? ` (last error: ${lastErr.message})` : '';
  throw new Error(`Condition "${label}" not reached before deadline${detail}`);
}

function spawnNodeService(
  entryPath: string,
  env: Record<string, string>,
): { proc: ChildProcess; logs: string[] } {
  const logs: string[] = [];
  const proc = spawn(process.execPath, [entryPath], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (chunk) => logs.push(String(chunk)));
  proc.stderr?.on('data', (chunk) => logs.push(String(chunk)));
  return { proc, logs };
}

async function stopProcess(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      proc.removeListener('exit', onExit);
      resolve();
    }, 5_000);
    proc.once('exit', onExit);
    proc.kill('SIGTERM');
  });
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.kill('SIGKILL');
  }
}

/** Minimal Keycloak Admin API stub for w-authorization user-existence lookups. */
async function startKeycloakAdminStub() {
  const server: HttpServer = createHttpServer((req, res) => {
    const url = req.url ?? '';
    if (url === '/realms/e2e/protocol/openid-connect/token') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'local-service-token',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
      );
      return;
    }
    const userMatch = url.match(/^\/admin\/realms\/e2e\/users\/([^/?]+)$/);
    if (userMatch) {
      const id = decodeURIComponent(userMatch[1]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, username: id, enabled: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return { baseUrl, close };
}

class SenderCreateApprovalRequestData extends CreateApprovalRequestData {}
class SenderUpdateParticipantsData extends UpdateParticipantsData {}

type ActorKey = 'admin' | 'senior' | 'pm' | 'pm2' | 'creator' | 'outsider';

describe('w-manage-approval E2E (8 mandatory scenarios via real api-gateway + w-authorization + service-discovery + Mongo rs0 + RabbitMQ)', () => {
  const savedEnv = { ...process.env };
  const workspaceApps = path.resolve(__dirname, '../../../apps');
  const gatewayRequire = createRequire(
    path.join(workspaceApps, 'api-gateway/package.json'),
  );

  const suffix = randomUUID().slice(0, 8);
  const prefix = process.env.TEST_CONTAINER_PREFIX?.trim() || 'ap4';
  const tag = `${prefix}-${suffix}`;
  const exchange = `pm.events.${tag}`;
  const approvalQueue = `w-manage-approval.${tag}`;
  const approvalDlq = `${approvalQueue}.dlq`;
  const senderQueue = `w-test-sender.${tag}`;
  const observerQueue = `ap4-observer.${tag}`;
  const approvalCollection = `approval_requests_${tag}`;
  const scopeCollection = `approval_scope_approvers_${tag}`;

  const actorIds: Record<ActorKey, string> = {
    admin: randomUUID(),
    senior: randomUUID(),
    pm: randomUUID(),
    pm2: randomUUID(),
    creator: randomUUID(),
    outsider: randomUUID(),
  };

  const tokens: Record<ActorKey, string> = {
    admin: '',
    senior: '',
    pm: '',
    pm2: '',
    creator: '',
    outsider: '',
  };

  let infra: TestInfraScope | undefined;
  let amqpConn: amqp.ChannelModel | undefined;
  let amqpChannel: amqp.Channel | undefined;
  let workerMongoConn: Connection | undefined;
  let jwks: FakeJwks | undefined;
  let kcAdminStub: Awaited<ReturnType<typeof startKeycloakAdminStub>> | undefined;

  let discoveryProc: ChildProcess | undefined;
  let authzProc: ChildProcess | undefined;
  let approvalProc: ChildProcess | undefined;
  let discoveryLogs: string[] = [];
  let authzLogs: string[] = [];
  let approvalLogs: string[] = [];

  let gatewayRuntime: any;
  let gatewayHttp: any;

  let publisherApp: INestApplication | undefined;
  let pubRabbit: RabbitMQService;

  let approvalsCol: Collection;
  let scopesCol: Collection;
  let inboxCol: Collection;

  async function httpRequest<T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    actor: ActorKey,
    payload?: unknown,
    requestId = `req-${randomUUID()}`,
  ): Promise<{ statusCode: number; body: T; requestId: string }> {
    const res = await gatewayHttp.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${tokens[actor]}`,
        'x-request-id': requestId,
      },
      ...(payload === undefined ? {} : { payload }),
    });
    const body = res.statusCode === 204 || !res.body ? undefined : res.json();
    return { statusCode: res.statusCode, body, requestId };
  }

  async function drainQueue(queueName: string): Promise<EventEnvelope[]> {
    const items: EventEnvelope[] = [];
    while (true) {
      const msg = await amqpChannel!.get(queueName, { noAck: true });
      if (!msg) break;
      const parsed = JSON.parse(msg.content.toString('utf8')) as {
        pattern?: string;
        data?: EventEnvelope;
      } & EventEnvelope;
      items.push(
        (parsed.pattern && parsed.data ? parsed.data : parsed) as EventEnvelope,
      );
    }
    return items;
  }

  async function nextObservedEvent(
    timeoutMs = 15_000,
  ): Promise<EventEnvelope<any>> {
    return until(
      async () => {
        const msg = await amqpChannel!.get(observerQueue, { noAck: true });
        if (!msg) return null;
        const parsed = JSON.parse(msg.content.toString('utf8')) as {
          pattern?: string;
          data?: EventEnvelope;
        } & EventEnvelope;
        return (
          parsed.pattern && parsed.data ? parsed.data : parsed
        ) as EventEnvelope<any>;
      },
      timeoutMs,
      'next approval_request.* event on observerQueue',
    );
  }

  function formatServiceDiagnostics(): string {
    return [
      `[service-discovery]\n${discoveryLogs.join('')}`,
      `[w-authorization]\n${authzLogs.join('')}`,
      `[w-manage-approval]\n${approvalLogs.join('')}`,
    ].join('\n---\n');
  }

  beforeAll(async () => {
    try {
      // 1. Isolated MongoDB replica set + RabbitMQ vhost via shared test infra helper
      infra = await acquireTestInfra({
        project: 'w-manage-approval',
        suite: 'e2e',
        services: ['mongo', 'rabbitmq'],
      });
      const authzMongoUri = infra.mongo!.databaseUri('authz');
      const workerMongoUri = infra.mongo!.databaseUri('worker');
      const publisherMongoUri = infra.mongo!.databaseUri('pub');
      // Services create no indexes (w-index-generator does); the stack creates the ones its scenarios rely on.
      await createAllTestIndexes(authzMongoUri);
      await createAllTestIndexes(
        workerMongoUri,
        MANAGE_APPROVAL_TEST_INDEXES.flatMap((spec) => [
          { ...spec, collection: approvalCollection },
        ]),
      );
      await createAllTestIndexes(publisherMongoUri);
      const rabbitUri = infra.rabbitmq!.uri;

      amqpConn = await amqp.connect(rabbitUri);
      amqpConn.on('error', () => undefined);
      amqpChannel = await amqpConn.createChannel();
      amqpChannel.on('error', () => undefined);
      await amqpChannel.assertExchange(exchange, 'topic', { durable: true });
      await amqpChannel.assertQueue(observerQueue, { durable: false });
      await amqpChannel.bindQueue(
        observerQueue,
        exchange,
        'approval_request.#',
      );
      await amqpChannel.bindQueue(
        observerQueue,
        exchange,
        'approval_request.rejected',
      );

      workerMongoConn = await createConnection(workerMongoUri).asPromise();
      approvalsCol = workerMongoConn.db!.collection(approvalCollection);
      scopesCol = workerMongoConn.db!.collection(scopeCollection);
      inboxCol = workerMongoConn.db!.collection(INBOX_COLLECTION);

      // 3. Fake JWKS server + signed JWTs + minimal Keycloak Admin stub
      jwks = await startFakeJwks({ realm: 'e2e', audience: 'w-identity' });
      kcAdminStub = await startKeycloakAdminStub();
      for (const key of Object.keys(actorIds) as ActorKey[]) {
        tokens[key] = jwks.signToken({ sub: actorIds[key] });
      }

      // 4. Spawn real service-discovery, w-authorization, w-manage-approval
      const discoveryPort = await freePort();
      const authzPort = await freePort();
      const authzHealthPort = await freePort();
      const approvalPort = await freePort();
      const approvalHealthPort = await freePort();
      const registryUrl = `http://127.0.0.1:${discoveryPort}`;

      const discoverySpawn = spawnNodeService(
        path.join(workspaceApps, 'service-discovery/dist/main.js'),
        {
          PORT: String(discoveryPort),
          REGISTRY_LEASE_TTL_MS: '30000',
        },
      );
      discoveryProc = discoverySpawn.proc;
      discoveryLogs = discoverySpawn.logs;

      await until(
        async () => {
          try {
            return (await fetch(`${registryUrl}/health`)).ok;
          } catch {
            return false;
          }
        },
        20_000,
        'service-discovery health',
      );

      const authzSpawn = spawnNodeService(
        path.join(workspaceApps, 'w-authorization/dist/main.js'),
        {
          PORT: String(authzPort),
          AUTHORIZATION_HOST: '127.0.0.1',
          HEALTH_PORT: String(authzHealthPort),
          SERVICE_NAME: 'w-authorization',
          SERVICE_ADVERTISE_HOST: '127.0.0.1',
          REGISTRY_URL: registryUrl,
          MONGODB_URI: authzMongoUri,
          RABBITMQ_URI: rabbitUri,
          RABBITMQ_QUEUE: `w-authorization.${tag}`,
          RABBITMQ_EXCHANGE: exchange,
          KEYCLOAK_URL: kcAdminStub.baseUrl,
          KEYCLOAK_REALM: 'e2e',
          KEYCLOAK_CLIENT_ID: 'identity-service',
          KEYCLOAK_CLIENT_SECRET: 'local-e2e-secret',
          KEYCLOAK_ISSUER: jwks.issuer,
          BOOTSTRAP_ADMIN_USER_ID: actorIds.admin,
        },
      );
      authzProc = authzSpawn.proc;
      authzLogs = authzSpawn.logs;

      const approvalSpawn = spawnNodeService(
        path.join(workspaceApps, 'w-manage-approval/dist/main.js'),
        {
          PORT: String(approvalPort),
          APPROVAL_HOST: '127.0.0.1',
          HEALTH_PORT: String(approvalHealthPort),
          SERVICE_NAME: 'w-manage-approval',
          SERVICE_ADVERTISE_HOST: '127.0.0.1',
          REGISTRY_URL: registryUrl,
          MONGODB_URI: workerMongoUri,
          RABBITMQ_URI: rabbitUri,
          RABBITMQ_QUEUE: approvalQueue,
          RABBITMQ_EXCHANGE: exchange,
          RABBITMQ_RETRY_DELAYS_MS: '150,300',
          APPROVAL_POLICY_CONFIG: path.resolve(__dirname, '../../../config/w-manage-approval/policies.json'),
          APPROVAL_COLLECTION: approvalCollection,
          APPROVAL_SCOPE_COLLECTION: scopeCollection,
          // Optional: point at a pre-check config to exercise it end to end.
          ...(process.env.E2E_APPROVAL_PRECHECK_CONFIG
            ? {
                APPROVAL_PRECHECK_CONFIG:
                  process.env.E2E_APPROVAL_PRECHECK_CONFIG,
              }
            : {}),
        },
      );
      approvalProc = approvalSpawn.proc;
      approvalLogs = approvalSpawn.logs;

      await until(
        async () => {
          try {
            const [zReady, aReady, regRes] = await Promise.all([
              fetch(`http://127.0.0.1:${authzHealthPort}/health/ready`),
              fetch(`http://127.0.0.1:${approvalHealthPort}/health/ready`),
              fetch(`${registryUrl}/v1/snapshot`),
            ]);
            if (!zReady.ok || !aReady.ok || !regRes.ok) return false;
            const text = JSON.stringify(await regRes.json());
            return (
              text.includes('w-authorization') &&
              text.includes('authorization.users.hasPermission') &&
              text.includes('w-manage-approval') &&
              text.includes('approval.inbox.list')
            );
          } catch {
            return false;
          }
        },
        30_000,
        'workers ready & registered in service-discovery',
      );

      // 5. Real api-gateway wired to real service-discovery + w-authorization + w-manage-approval
      const { buildGateway } = gatewayRequire('./dist/gateway/bootstrap.js');
      const { createGatewayApp } = gatewayRequire('./dist/create-app.js');
      gatewayRuntime = await buildGateway({
        project: 'identity',
        auth: { issuer: jwks.issuer, audience: 'w-identity' },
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

      for (const op of [
        'authorization.access.resolve',
        'authorization.users.assignRole',
        'approval.inbox.list',
        'approval.mine.list',
        'approval.list',
        'approval.get',
        'approval.approve',
        'approval.reject',
      ]) {
        await until(
          async () => (await gatewayRuntime.discovery.resolve(op)).length === 1,
          15_000,
          `gateway discovery resolve ${op}`,
        );
      }

      gatewayHttp = await createGatewayApp(gatewayRuntime);
      await gatewayHttp.init();

      // Assign roles through real gateway HTTP endpoints
      const seniorAssign = await httpRequest(
        'PUT',
        `/users/${actorIds.senior}/role`,
        'admin',
        { roleKey: 'senior-manager' },
      );
      expect(seniorAssign.statusCode).toBe(200);

      for (const key of ['pm', 'pm2', 'creator', 'outsider'] as const) {
        const res = await httpRequest(
          'PUT',
          `/users/${actorIds[key]}/role`,
          'admin',
          { roleKey: 'member' },
        );
        expect(res.statusCode).toBe(200);
      }

      // 6. Test sender Nest app publishing commands to the isolated approval queue
      resetDecoratedIntegrationEvents();
      resetDecoratedOutgoingCommands();

      @OutgoingCommand({
        target: 'w-manage-approval',
        pattern: 'approval.create_request',
        version: 2,
        data: SenderCreateApprovalRequestData,
      })
      class TestCreateApprovalRequestCommand extends BaseCommand<SenderCreateApprovalRequestData> {}

      @OutgoingCommand({
        target: 'w-manage-approval',
        pattern: 'approval.update_participants',
        version: 1,
        data: SenderUpdateParticipantsData,
      })
      class TestUpdateParticipantsCommand extends BaseCommand<SenderUpdateParticipantsData> {}


      process.env.SERVICE_NAME = `w-test-sender-${tag}`;
      process.env.RABBITMQ_COMMAND_TARGETS = `w-manage-approval=${approvalQueue}`;

      @Module({
        imports: [
          CqrsModule.forRoot(),
          DatabaseModule.forRoot({ uri: publisherMongoUri }),
          RabbitMQModule.forRoot({
            uri: rabbitUri,
            queue: senderQueue,
            exchange,
            retryDelaysMs: [],
          }),
          EventPublishModule.forRoot({
            exchange,
            relay: { intervalMs: 40, batchSize: 10, leaseMs: 5000 },
          }),
          CommandPublishModule.forFeature([
            TestCreateApprovalRequestCommand,
            TestUpdateParticipantsCommand,
          ]),
        ],
      })
      class TestSenderApp {}

      publisherApp = await NestFactory.create(TestSenderApp, {
        logger: false,
        abortOnError: false,
      });
      await publisherApp.init();
      pubRabbit = publisherApp.get(RabbitMQService);
      delete process.env.RABBITMQ_COMMAND_TARGETS;
    } catch (error) {
      throw new Error(
        `AP4 E2E beforeAll failed: ${error instanceof Error ? error.message : String(error)}\n${formatServiceDiagnostics()}`,
        { cause: error },
      );
    }
  }, 120_000);

  afterAll(async () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, savedEnv);
    resetDecoratedOutgoingCommands();
    resetDecoratedIntegrationEvents();

    await publisherApp?.close().catch(() => undefined);
    if (gatewayHttp) await gatewayHttp.close().catch(() => undefined);
    if (gatewayRuntime) {
      gatewayRuntime.discovery?.close();
      await gatewayRuntime.transport?.close().catch(() => undefined);
    }
    await Promise.all([
      stopProcess(approvalProc),
      stopProcess(authzProc),
      stopProcess(discoveryProc),
    ]);
    await jwks?.close().catch(() => undefined);
    await kcAdminStub?.close().catch(() => undefined);
    await workerMongoConn?.close().catch(() => undefined);

    let closeTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          await amqpChannel?.close().catch(() => undefined);
          await amqpConn?.close().catch(() => undefined);
        })(),
        new Promise<void>((resolve) => {
          closeTimeout = setTimeout(resolve, 2000);
        }),
      ]);
    } finally {
      clearTimeout(closeTimeout);
      await infra?.cleanup();
    }
  }, 30_000);

  beforeEach(async () => {
    await Promise.all([
      approvalsCol.deleteMany({}),
      scopesCol.deleteMany({}),
      inboxCol.deleteMany({}),
    ]);
    await drainQueue(observerQueue);
    await drainQueue(approvalDlq);
  });

  async function publish(pattern: string, data: Record<string, unknown>, actor: ActorKey = 'creator', version = 1, source = 'w-resource-management') {
    const id = randomUUID();
    await pubRabbit.publishCommand({ id, pattern, version, source, target: 'w-manage-approval', occurredAt: new Date().toISOString(), correlationId: id, actor: { type: 'user', id: actorIds[actor] }, data }, { queue: approvalQueue });
    return id;
  }

  function payload(type = 'task', approver = actorIds.pm) {
    const id = randomUUID();
    return { subject: { type, id, label: `Review ${id}` }, scope: { type: 'project', id: randomUUID(), label: 'Project' }, participants: type === 'task' ? { projectManager: [approver] } : {} };
  }

  async function create(data = payload(), actor: ActorKey = 'creator') {
    await publish('approval.create_request', data, actor, 2);
    return until(async () => {
      const response = await httpRequest<Page<ApprovalRequestView>>('GET', '/approvals/mine', actor);
      return response.body?.items?.find((item) => item.subject.id === data.subject.id && (item.status === 'pending' || actor !== 'creator'));
    }, 20_000, 'created approval in requester list');
  }

  async function event(action: string) {
    return until(async () => {
      const next = await nextObservedEvent(3000);
      return next.action === action ? next : null;
    }, 20_000, `approval ${action} event`);
  }

  it('creates a task step with named and permission approvers, then approves through the gateway', async () => {
    const data = payload();
    const request = await create(data);
    expect(request.status).toBe('pending');
    expect(request.steps[0]).toMatchObject({ approverIds: [actorIds.pm], approverPermission: 'approvals:decide', status: 'pending' });
    const created = await event('created');
    expect(created.version).toBe(2);
    expect(created.data).toMatchObject({ subject: data.subject, scope: data.scope, requesterId: actorIds.creator, status: 'pending', step: { approverIds: [actorIds.pm], approverPermission: 'approvals:decide' } });
    expect(created.activity).toBeDefined();
    const response = await httpRequest('POST', `/approvals/${request.id}/approve`, 'pm', { note: 'Approved' });
    expect(response.statusCode).toBe(200);
    expect(response.body.status).toBe('approved');
    const approved = await event('approved');
    expect(approved.version).toBe(2);
    expect(approved.data).toMatchObject({ requestId: request.id, requesterId: actorIds.creator, decidedBy: actorIds.pm, auto: false });
  }, 30000);

  it('uses permission-only approvers for timesheets and allows a permission holder to decide', async () => {
    const request = await create(payload('timesheet'));
    expect(request.steps[0]).toMatchObject({ approverIds: [], approverPermission: 'approvals:decide' });
    expect((await event('created')).data.step).toMatchObject({ approverIds: [], approverPermission: 'approvals:decide' });
    const response = await httpRequest('POST', `/approvals/${request.id}/approve`, 'senior');
    expect(response.statusCode).toBe(200);
    expect((await event('approved')).data.decidedBy).toBe(actorIds.senior);
  }, 30000);

  it.each([['pm', 'task'], ['senior', 'timesheet']] as const)('auto-approves a qualifying %s requester on %s', async (actor, type) => {
    const request = await create(payload(type), actor);
    expect(request.status).toBe('approved');
    expect((await event('created')).data.status).toBe('approved');
    expect((await event('approved')).data).toMatchObject({ requestId: request.id, requesterId: actorIds[actor], auto: true });
  }, 30000);

  it('requires a rejection note and emits a v2 rejected event', async () => {
    const request = await create();
    expect((await httpRequest('POST', `/approvals/${request.id}/reject`, 'pm', {})).statusCode).toBe(400);
    const response = await httpRequest('POST', `/approvals/${request.id}/reject`, 'pm', { note: 'Please correct this' });
    expect(response.statusCode).toBe(200);
    expect(response.body.status).toBe('rejected');
    const rejected = await event('rejected');
    expect(rejected.version).toBe(2);
    expect(rejected.data).toMatchObject({ requestId: request.id, requesterId: actorIds.creator, decidedBy: actorIds.pm, note: 'Please correct this' });
  }, 30000);

  it('requires a note for changes and creates a new request after changes are requested', async () => {
    const data = payload();
    const request = await create(data);
    expect((await httpRequest('POST', `/approvals/${request.id}/request-changes`, 'pm', {})).statusCode).toBe(400);
    const response = await httpRequest('POST', `/approvals/${request.id}/request-changes`, 'pm', { note: 'Please revise' });
    expect(response.statusCode).toBe(200);
    expect(response.body.status).toBe('changes_requested');
    expect((await event('changes_requested')).data).toMatchObject({ requestId: request.id, note: 'Please revise', requesterId: actorIds.creator });
    const next = await create(data);
    expect(next.id).not.toBe(request.id);
    expect(next.status).toBe('pending');
  }, 30000);

  it.each(['task', 'timesheet'])('withdraws a pending %s request and includes its approvers', async (type) => {
    const request = await create(payload(type));
    expect((await httpRequest('POST', `/approvals/${request.id}/withdraw`, 'outsider')).statusCode).not.toBe(200);
    const response = await httpRequest('POST', `/approvals/${request.id}/withdraw`, 'creator');
    expect(response.statusCode).toBe(200);
    expect(response.body.status).toBe('withdrawn');
    expect((await event('withdrawn')).data).toMatchObject({ requestId: request.id, withdrawnBy: actorIds.creator, approverIds: type === 'task' ? [actorIds.pm] : [], approverPermission: 'approvals:decide' });
  }, 30000);

  it('applies newer participant revisions and ignores older revisions', async () => {
    const data = payload();
    const request = await create(data);
    await publish('approval.update_participants', { scope: data.scope, role: 'projectManager', userIds: [actorIds.pm2], revision: 2 }, 'admin');
    await until(async () => {
      const response = await httpRequest<ApprovalRequestView>('GET', `/approvals/${request.id}`, 'creator');
      return response.body?.steps[0].approverIds.includes(actorIds.pm2);
    }, 20000, 'participant update');
    const olderId = await publish('approval.update_participants', { scope: data.scope, role: 'projectManager', userIds: [actorIds.pm], revision: 1 }, 'admin');
    await until(async () => inboxCol.findOne({ eventId: olderId }), 20000, 'older revision consumed');
    const current = await httpRequest<ApprovalRequestView>('GET', `/approvals/${request.id}`, 'creator');
    expect(current.body.steps[0].approverIds).toEqual([actorIds.pm2]);
  }, 30000);

  it('rejects v1 commands and invalid v2 data to the dead-letter queue', async () => {
    for (const [version, data] of [[1, payload()], [2, { ...payload(), participants: { projectManager: [] } }]] as const) {
      const id = await publish('approval.create_request', data, 'creator', version);
      const message = await until(async () => amqpChannel!.get(approvalDlq, { noAck: true }), 20000, 'invalid command dead-lettered');
      const envelope = JSON.parse(message.content.toString());
      expect((envelope.pattern && envelope.data ? envelope.data : envelope).id).toBe(id);
    }
  }, 45000);
});
