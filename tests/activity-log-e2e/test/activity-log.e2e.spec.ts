import 'reflect-metadata';
import { createDefaultTypes, type WithDefaultType } from '../../resource-e2e/test/helpers/default-types';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import * as path from 'node:path';
import { Controller, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { CqrsModule, EventBus } from '@nestjs/cqrs';
import { Payload } from '@nestjs/microservices';
import * as amqp from 'amqplib';
import { IsNotEmpty, IsString, IsUUID } from 'class-validator';
import { createConnection, type Connection } from 'mongoose';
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
  BaseEvent,
  ConsumedEvent,
  EventConsumeModule,
  EventPublishModule,
  IntegrationEvent,
  resetDecoratedIntegrationEvents,
  type ConsumedEnvelope,
} from '@lib-infrastructure/events';
import type { Page } from '@lib-infrastructure/pagination';
import {
  RabbitMQModule,
  RabbitMQService,
  startRabbitMQ,
  type RmqEvent,
} from '@lib-infrastructure/rabbitmq';
import type { ActivityLogEntry } from '../../../apps/w-activity-log/src/domain/models/activity-log';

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
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await delay(50);
  }
  throw new Error('Condition not reached before deadline');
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

class ConsumedTaskCompletedData {
  @IsUUID('4')
  taskId!: string;

  @IsUUID('4')
  projectId!: string;
}

class FollowUpNotifiedData {
  @IsUUID('4')
  taskId!: string;

  @IsUUID('4')
  projectId!: string;

  @IsString()
  @IsNotEmpty()
  summary!: string;
}

describe('Activity Log E2E (6 plan scenarios + real HTTP api-gateway privacy & authorization)', () => {
  const savedEnv = { ...process.env };
  const workspaceApps = path.resolve(__dirname, '../../../apps');
  const gatewayRequire = createRequire(
    path.join(workspaceApps, 'api-gateway/package.json'),
  );
  const tag = `al5-${randomUUID().slice(0, 8)}`;
  const exchange = 'pm.events';
  const activityQueue = `w-activity-log.${tag}`;
  const resourceQueue = `w-resource-management.${tag}`;
  const approvalQueue = `w-manage-approval.${tag}`;
  const activityCollection = `activity_logs_${tag}`;
  const usersCollection = `users_${tag}`;

  const adminId = randomUUID();
  const managerId = randomUUID();
  const memberId = randomUUID();
  const outsiderId = randomUUID();
  const readerId = randomUUID();

  let infra: TestInfraScope | undefined;
  let mongoUri: string;
  let rabbitUri: string;
  let amqpConn: amqp.ChannelModel | undefined;
  let amqpChannel: amqp.Channel | undefined;
  let mongoConn: Connection | undefined;

  let jwks: FakeJwks | undefined;
  let kcAdminStub: Awaited<ReturnType<typeof startKeycloakAdminStub>> | undefined;
  let discoveryProc: ChildProcess | undefined;
  let authzProc: ChildProcess | undefined;
  let resourceProc: ChildProcess | undefined;
  let approvalProc: ChildProcess | undefined;
  let activityProc: ChildProcess | undefined;
  let gatewayRuntime: any;
  let gatewayHttp: any;

  const tokens: Record<
    'admin' | 'manager' | 'member' | 'outsider' | 'reader',
    string
  > = {
    admin: '',
    manager: '',
    member: '',
    outsider: '',
    reader: '',
  };

  let withType: WithDefaultType = (_method, _url, body) => body;
  async function httpRequest<T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    actor: keyof typeof tokens,
    payload?: unknown,
  ): Promise<{ statusCode: number; body: T }> {
    const res = await gatewayHttp.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${tokens[actor]}`,
        'x-request-id': randomUUID(),
      },
      ...(payload === undefined ? {} : { payload: withType(method, url, payload) }),
    });
    const body = res.statusCode === 204 || !res.body ? undefined : res.json();
    return { statusCode: res.statusCode, body };
  }

  beforeAll(async () => {
    infra = await acquireTestInfra({
      project: 'w-activity-log',
      suite: 'e2e',
      services: ['mongo', 'rabbitmq'],
    });
    mongoUri = infra.mongo!.uri;
    rabbitUri = infra.rabbitmq!.uri;

    amqpConn = await amqp.connect(rabbitUri);
    amqpConn.on('error', () => undefined);
    amqpChannel = await amqpConn.createChannel();
    amqpChannel.on('error', () => undefined);
    await amqpChannel.assertExchange(exchange, 'topic', { durable: true });

    mongoConn = await createConnection(mongoUri).asPromise();

    jwks = await startFakeJwks({ realm: 'e2e', audience: 'w-identity' });
    kcAdminStub = await startKeycloakAdminStub();
    tokens.admin = jwks.signToken({ sub: adminId });
    tokens.manager = jwks.signToken({ sub: managerId });
    tokens.member = jwks.signToken({ sub: memberId });
    tokens.outsider = jwks.signToken({ sub: outsiderId });
    tokens.reader = jwks.signToken({ sub: readerId });

    const discoveryPort = await freePort();
    const authzPort = await freePort();
    const authzHealthPort = await freePort();
    const resourcePort = await freePort();
    const resourceHealthPort = await freePort();
    const approvalPort = await freePort();
    const approvalHealthPort = await freePort();
    const activityPort = await freePort();
    const activityHealthPort = await freePort();
    const registryUrl = `http://127.0.0.1:${discoveryPort}`;

    // 1. Real service-discovery
    discoveryProc = spawnNodeService(
      path.join(workspaceApps, 'service-discovery/dist/main.js'),
      {
        PORT: String(discoveryPort),
        REGISTRY_LEASE_TTL_MS: '30000',
      },
    ).proc;
    await until(async () => {
      try {
        return (await fetch(`${registryUrl}/health`)).ok;
      } catch {
        return false;
      }
    }, 20_000);

    // 2. Real w-authorization (with BOOTSTRAP_ADMIN_USER_ID = adminId)
    authzProc = spawnNodeService(
      path.join(workspaceApps, 'w-authorization/dist/main.js'),
      {
        PORT: String(authzPort),
        AUTHORIZATION_HOST: '127.0.0.1',
        HEALTH_PORT: String(authzHealthPort),
        SERVICE_NAME: 'w-authorization',
        SERVICE_ADVERTISE_HOST: '127.0.0.1',
        REGISTRY_URL: registryUrl,
        MONGODB_URI: mongoUri,
        KEYCLOAK_URL: kcAdminStub.baseUrl,
        KEYCLOAK_REALM: 'e2e',
        KEYCLOAK_CLIENT_ID: 'identity-service',
        KEYCLOAK_CLIENT_SECRET: 'local-e2e-secret',
        KEYCLOAK_ISSUER: jwks.issuer,
        BOOTSTRAP_ADMIN_USER_ID: adminId,
      },
    ).proc;

    // 3. Real w-activity-log
    activityProc = spawnNodeService(
      path.join(workspaceApps, 'w-activity-log/dist/main.js'),
      {
        PORT: String(activityPort),
        ACTIVITY_LOG_HOST: '127.0.0.1',
        HEALTH_PORT: String(activityHealthPort),
        SERVICE_NAME: 'w-activity-log',
        SERVICE_ADVERTISE_HOST: '127.0.0.1',
        REGISTRY_URL: registryUrl,
        MONGODB_URI: mongoUri,
        RABBITMQ_URI: rabbitUri,
        RABBITMQ_QUEUE: activityQueue,
        RABBITMQ_EXCHANGE: exchange,
        RABBITMQ_RETRY_DELAYS_MS: '200,400',
        ACTIVITY_COLLECTION: activityCollection,
        USERS_COLLECTION: usersCollection,
        USERS_ID_FIELD: 'keycloakUserId',
      },
    ).proc;

    // 4. Real w-resource-management
    resourceProc = spawnNodeService(
      path.join(workspaceApps, 'w-resource-management/dist/main.js'),
      {
        PORT: String(resourcePort),
        RESOURCE_HOST: '127.0.0.1',
        HEALTH_PORT: String(resourceHealthPort),
        SERVICE_NAME: 'w-resource-management',
        SERVICE_ADVERTISE_HOST: '127.0.0.1',
        REGISTRY_URL: registryUrl,
        MONGODB_URI: mongoUri,
        RABBITMQ_URI: rabbitUri,
        RABBITMQ_QUEUE: resourceQueue,
        RABBITMQ_EXCHANGE: exchange,
        RABBITMQ_COMMAND_TARGETS: `w-manage-approval=${approvalQueue}`,
        RABBITMQ_RETRY_DELAYS_MS: 'none',
        USERS_COLLECTION: usersCollection,
        USERS_ID_FIELD: 'keycloakUserId',
        KEYCLOAK_ISSUER: jwks.issuer,
      },
    ).proc;

    // 4b. Real w-manage-approval (consumes approval commands -> approval_request.approved)
    approvalProc = spawnNodeService(
      path.join(workspaceApps, 'w-manage-approval/dist/main.js'),
      {
        PORT: String(approvalPort),
        APPROVAL_HOST: '127.0.0.1',
        HEALTH_PORT: String(approvalHealthPort),
        SERVICE_NAME: 'w-manage-approval',
        SERVICE_ADVERTISE_HOST: '127.0.0.1',
        REGISTRY_URL: registryUrl,
        MONGODB_URI: mongoUri,
        RABBITMQ_URI: rabbitUri,
        RABBITMQ_QUEUE: approvalQueue,
        RABBITMQ_EXCHANGE: exchange,
        RABBITMQ_RETRY_DELAYS_MS: 'none',
        APPROVAL_PRECHECK_CONFIG: path.resolve(
          __dirname,
          '../../../config/w-manage-approval/precheck.json',
        ),
        APPROVAL_STATUS_CALLERS: 'system:w-resource-management',
      },
    ).proc;

    // Wait for all 4 workers to be ready & registered in service-discovery
    await until(async () => {
      try {
        const [zReady, rReady, pReady, aReady, regRes] = await Promise.all([
          fetch(`http://127.0.0.1:${authzHealthPort}/health/ready`),
          fetch(`http://127.0.0.1:${resourceHealthPort}/health/ready`),
          fetch(`http://127.0.0.1:${approvalHealthPort}/health/ready`),
          fetch(`http://127.0.0.1:${activityHealthPort}/health/ready`),
          fetch(`${registryUrl}/v1/snapshot`),
        ]);
        if (!zReady.ok || !rReady.ok || !pReady.ok || !aReady.ok || !regRes.ok)
          return false;
        const text = JSON.stringify(await regRes.json());
        return (
          text.includes('w-authorization') &&
          text.includes('w-activity-log') &&
          text.includes('w-resource-management') &&
          text.includes('w-manage-approval')
        );
      } catch {
        return false;
      }
    }, 30_000);

    // 5. Real api-gateway wired to real service-discovery + w-authorization + workers
    const { buildGateway } = gatewayRequire('./dist/gateway/bootstrap.js');
    const { createGatewayApp } = gatewayRequire('./dist/create-app.js');
    gatewayRuntime = await buildGateway({
      project: 'identity',
      auth: { issuer: jwks.issuer, audience: 'w-identity' },
      authz: { cacheTtlMs: 1, cacheMaxEntries: 100 },
      specPath: path.join(workspaceApps, 'api-gateway/specs/identity/openapi.yml'),
      specsDir: path.join(workspaceApps, 'api-gateway/specs'),
      discovery: { url: registryUrl, pollIntervalMs: 100 },
      rpcTimeoutMs: 10_000,
      bodyLimit: 1_048_576,
      failoverMaxAttempts: 1,
      port: 0,
    });
    for (const op of [
      'authorization.access.resolve',
      'projects.activities.list',
      'activity.list',
      'approval.inbox.list',
    ]) {
      await until(
        async () => (await gatewayRuntime.discovery.resolve(op)).length === 1,
        15_000,
      );
    }
    gatewayHttp = await createGatewayApp(gatewayRuntime);
    await gatewayHttp.init();
  }, 120_000);

  afterAll(async () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, savedEnv);
    resetDecoratedIntegrationEvents();

    if (gatewayHttp) await gatewayHttp.close().catch(() => undefined);
    if (gatewayRuntime) {
      gatewayRuntime.discovery?.close();
      await gatewayRuntime.transport?.close().catch(() => undefined);
    }
    await Promise.all([
      stopProcess(resourceProc),
      stopProcess(approvalProc),
      stopProcess(activityProc),
      stopProcess(authzProc),
      stopProcess(discoveryProc),
    ]);
    await jwks?.close().catch(() => undefined);
    await kcAdminStub?.close().catch(() => undefined);
    await mongoConn?.close().catch(() => undefined);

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

  it(
    'passes all 6 plan E2E scenarios through real HTTP api-gateway with real JWT verification and w-authorization privacy enforcement',
    async () => {
      const activities = mongoConn!.db!.collection(activityCollection);
      const users = mongoConn!.db!.collection(usersCollection);

      // Seed users docs (displayName + username as w-identity AL2 persists)
      await users.insertMany([
        {
          _id: randomUUID() as any,
          keycloakUserId: memberId,
          username: 'member.bob',
          displayName: 'Bob Member',
        },
        {
          _id: randomUUID() as any,
          keycloakUserId: managerId,
          username: 'alice.pm',
          displayName: 'Alice Manager',
        },
      ]);

      // Manual operator bindings on w-activity-log queue
      await amqpChannel!.bindQueue(activityQueue, exchange, 'task.completed');
      await amqpChannel!.bindQueue(activityQueue, exchange, 'audit.raw_ping');
      await amqpChannel!.bindQueue(
        activityQueue,
        exchange,
        'task.followup_notified',
      );

      // Scenario 5 helper: real @ConsumedEvent + Outbox follow-up publisher
      resetDecoratedIntegrationEvents();

      @IntegrationEvent({
        type: 'task',
        action: 'followup_notified',
        version: 1,
        data: FollowUpNotifiedData,
        activity: (d) => ({
          target: { type: 'task', id: d.taskId, label: d.summary },
          scope: { projectId: d.projectId, label: 'Follow-up Scope' },
        }),
      })
      class FollowUpNotifiedEvent extends BaseEvent<FollowUpNotifiedData> {}

      const consumerServiceName = `w-followup-${tag}`;
      const consumerQueue = `${consumerServiceName}.q`;

      @Controller()
      class FollowUpConsumer {
        constructor(private readonly eventBus: EventBus) {}

        @ConsumedEvent({
          type: 'task',
          action: 'completed',
          version: 1,
          data: ConsumedTaskCompletedData,
        })
        async onTaskCompleted(
          @Payload() event: ConsumedEnvelope<ConsumedTaskCompletedData>,
        ): Promise<void> {
          this.eventBus.publish(
            new FollowUpNotifiedEvent({
              taskId: event.data.taskId,
              projectId: event.data.projectId,
              summary: 'Follow-up notification sent',
            }),
          );
        }
      }

      process.env.SERVICE_NAME = consumerServiceName;

      @Module({
        imports: [
          CqrsModule.forRoot(),
          DatabaseModule.forRoot({ uri: mongoUri }),
          RabbitMQModule.forRoot({
            uri: rabbitUri,
            queue: consumerQueue,
            exchange,
            retryDelaysMs: [200],
            startupTimeoutMs: 5000,
            timeoutMs: 3000,
          }),
          EventPublishModule.forRoot({
            exchange,
            relay: { intervalMs: 50, batchSize: 10, leaseMs: 5000 },
          }),
          EventPublishModule.forFeature([FollowUpNotifiedEvent]),
          EventConsumeModule.forRoot(),
        ],
        controllers: [FollowUpConsumer],
      })
      class FollowUpApp {}

      const followUpApp = await NestFactory.create(FollowUpApp, {
        logger: false,
        abortOnError: false,
      });
      await followUpApp.init();
      await startRabbitMQ(followUpApp);
      const followUpRabbit = followUpApp.get(RabbitMQService);

      try {
        // ===================================================================
        // F2 HTTP check: admin cannot grant reserved activities:read-all to
        // a new custom role or an existing non-admin role through api-gateway.
        // ===================================================================
        const createBadRole = await httpRequest('POST', '/roles', 'admin', {
          key: 'leaky-role',
          name: 'Leaky Role',
          permissionKeys: ['activities:read-all'],
        });
        expect(createBadRole.statusCode).toBe(400);

        const addBadPerm = await httpRequest(
          'POST',
          '/roles/member/permissions',
          'admin',
          { permissionKeys: ['activities:read-all'] },
        );
        expect(addBadPerm.statusCode).toBe(400);

        const createReaderRole = await httpRequest('POST', '/roles', 'admin', {
          key: 'activity-reader',
          name: 'Activity Reader',
          permissionKeys: ['activities:read'],
        });
        expect(createReaderRole.statusCode).toBe(201);

        const assignReaderRole = await httpRequest(
          'PUT',
          `/users/${readerId}/role`,
          'admin',
          { roleKey: 'activity-reader' },
        );
        expect(assignReaderRole.statusCode).toBe(200);

        withType = await createDefaultTypes((url, body) =>
          httpRequest('POST', url as string, 'admin', body),
        );

        // ===================================================================
        // Scenario 1: Create Project A + Project B via HTTP api-gateway,
        // add ordinary member to Project A, complete a task -> activity_logs
        // has defined record with actor label from users + target/scope labels.
        // ===================================================================
        const projARes = await httpRequest('POST', '/projects', 'admin', {
          key: 'AL5A',
          name: 'Project Alpha',
          managerId,
        });
        expect(projARes.statusCode).toBe(201);
        const projectA = projARes.body;

        const projBRes = await httpRequest('POST', '/projects', 'admin', {
          key: 'AL5B',
          name: 'Project Beta',
          managerId: adminId,
        });
        expect(projBRes.statusCode).toBe(201);
        const projectB = projBRes.body;

        // Add ordinary member (memberId) to Project A ONLY
        const addMemberRes = await httpRequest(
          'POST',
          `/projects/${projectA.id}/members`,
          'manager',
          { userId: memberId },
        );
        expect(addMemberRes.statusCode).toBe(201);

        // Create and complete a task in Project A (by manager) and one in Project B (by admin)
        const taskARes = await httpRequest(
          'POST',
          `/projects/${projectA.id}/tasks`,
          'manager',
          { title: 'Alpha Task 1', assigneeId: memberId },
        );
        expect(taskARes.statusCode).toBe(201);
        const taskA = taskARes.body;

        for (const status of ['in_progress', 'in_review']) {
          const st = await httpRequest(
            'POST',
            `/tasks/${taskA.id}/status`,
            'manager',
            { status },
          );
          expect(st.statusCode).toBe(200);
        }

        const taskBRes = await httpRequest(
          'POST',
          `/projects/${projectB.id}/tasks`,
          'admin',
          { title: 'Beta Secret Task' },
        );
        expect(taskBRes.statusCode).toBe(201);
        const taskB = taskBRes.body;
        for (const status of ['in_progress', 'in_review']) {
          const st = await httpRequest(
            'POST',
            `/tasks/${taskB.id}/status`,
            'admin',
            { status },
          );
          expect(st.statusCode).toBe(200);
        }

        const taskAActivity = await until(async () =>
          activities.findOne({
            type: 'task',
            action: 'completed',
            'target.id': taskA.id,
          }),
        );
        expect(taskAActivity.kind).toBe('defined');
        expect(taskAActivity.actor).toEqual({
          type: 'user',
          id: managerId,
          label: 'Alice Manager',
          username: 'alice.pm',
        });
        expect(taskAActivity.target).toEqual({
          type: 'task',
          id: taskA.id,
          label: 'Alpha Task 1',
        });
        expect(taskAActivity.scope).toEqual({
          projectId: projectA.id,
          label: 'Project Alpha',
        });
        expect(Object.hasOwn(taskAActivity, 'data')).toBe(false);

        // ===================================================================
        // Scenario 5: Consumer-chain follow-up event preserves original actor.
        // ===================================================================
        const followUpA = await until(async () =>
          activities.findOne({
            type: 'task',
            action: 'followup_notified',
            'target.id': taskA.id,
          }),
        );
        expect(followUpA.kind).toBe('defined');
        expect(followUpA.causationId).toBe(taskAActivity._id);
        expect(followUpA.correlationId).toBe(taskAActivity.correlationId);
        expect(followUpA.actor).toEqual({
          type: 'user',
          id: managerId,
          label: 'Alice Manager',
          username: 'alice.pm',
        });

        // ===================================================================
        // Scenario 3: Manually bound undefined event -> stored as undefined
        // with raw data; admin-only via HTTP GET /activities.
        // ===================================================================
        const rawEventId = randomUUID();
        const rawEvent: RmqEvent = {
          id: rawEventId,
          type: 'audit',
          action: 'raw_ping',
          version: 1,
          source: 'w-external-tool',
          occurredAt: new Date(Date.now() + 1000).toISOString(),
          correlationId: `corr-${rawEventId}`,
          actor: { type: 'system', id: 'w-external-tool' },
          data: { detail: 'raw-unstructured-payload' },
        };
        await followUpRabbit.publishEvent(rawEvent, { exchange });

        const rawDoc = await until(async () =>
          activities.findOne({ _id: rawEventId as any }),
        );
        expect(rawDoc.kind).toBe('undefined');
        expect(rawDoc.data).toEqual({ detail: 'raw-unstructured-payload' });

        // Wait for Project B task completion activity as well
        const taskBActivity = await until(async () =>
          activities.findOne({
            type: 'task',
            action: 'completed',
            'target.id': taskB.id,
          }),
        );

        // ===================================================================
        // Scenario 2 & F4 HTTP Privacy Matrix through real api-gateway:
        // - Ordinary member sees Project A's defined activities (200)
        // - Ordinary member denied on Project B (404)
        // - Outsider denied on Project A (404)
        // - Neither activities:read nor activities:read-all -> GET /activities 403
        // - activities:read only -> defined only (200), kind=undefined -> 403
        // - activities:read-all (admin) -> defined + undefined on GET /activities (200)
        // - Crafted query/cursor cannot switch project or weaken kind=defined
        // ===================================================================
        const memberProjectA = await httpRequest<Page<ActivityLogEntry>>(
          'GET',
          `/projects/${projectA.id}/activities`,
          'member',
        );
        expect(memberProjectA.statusCode).toBe(200);
        expect(
          memberProjectA.body.items.some((i) => i.id === taskAActivity._id),
        ).toBe(true);
        expect(
          memberProjectA.body.items.every(
            (i) => i.kind === 'defined' && i.scope?.projectId === projectA.id,
          ),
        ).toBe(true);
        expect(
          memberProjectA.body.items.some((i) => i.id === rawEventId),
        ).toBe(false);
        expect(
          memberProjectA.body.items.some((i) => i.id === taskBActivity._id),
        ).toBe(false);

        // Ordinary member denied on Project B (not a member)
        const memberProjectB = await httpRequest(
          'GET',
          `/projects/${projectB.id}/activities`,
          'member',
        );
        expect(memberProjectB.statusCode).toBe(404);

        // Outsider denied on Project A
        const outsiderProjectA = await httpRequest(
          'GET',
          `/projects/${projectA.id}/activities`,
          'outsider',
        );
        expect(outsiderProjectA.statusCode).toBe(404);

        // Actors with neither activities:read nor activities:read-all -> 403 on GET /activities
        for (const actor of ['member', 'manager', 'outsider'] as const) {
          for (const url of [
            '/activities',
            '/activities?kind=defined',
            '/activities?kind=undefined',
          ]) {
            expect((await httpRequest('GET', url, actor)).statusCode).toBe(403);
          }
        }

        // Actor with activities:read only sees defined activities across projects, never undefined
        const readerGlobal = await httpRequest<Page<ActivityLogEntry>>(
          'GET',
          '/activities',
          'reader',
        );
        expect(readerGlobal.statusCode).toBe(200);
        expect(
          readerGlobal.body.items.some((i) => i.id === taskAActivity._id),
        ).toBe(true);
        expect(
          readerGlobal.body.items.some((i) => i.id === taskBActivity._id),
        ).toBe(true);
        expect(
          readerGlobal.body.items.every(
            (i) => i.kind === 'defined' && !Object.hasOwn(i, 'data'),
          ),
        ).toBe(true);
        expect(
          readerGlobal.body.items.some((i) => i.id === rawEventId),
        ).toBe(false);

        const readerDefined = await httpRequest<Page<ActivityLogEntry>>(
          'GET',
          '/activities?kind=defined',
          'reader',
        );
        expect(readerDefined.statusCode).toBe(200);
        expect(
          readerDefined.body.items.some((i) => i.id === taskAActivity._id),
        ).toBe(true);
        expect(
          readerDefined.body.items.some((i) => i.id === taskBActivity._id),
        ).toBe(true);
        expect(
          readerDefined.body.items.some((i) => i.id === rawEventId),
        ).toBe(false);

        const readerUndefined = await httpRequest(
          'GET',
          '/activities?kind=undefined',
          'reader',
        );
        expect(readerUndefined.statusCode).toBe(403);
        expect(readerUndefined.body.code).toBe('FORBIDDEN');

        // Project-scoped route remains governed by project membership, not activities:read
        expect(
          (
            await httpRequest(
              'GET',
              `/projects/${projectA.id}/activities`,
              'reader',
            )
          ).statusCode,
        ).toBe(404);

        // Admin (activities:read-all) sees defined + undefined on GET /activities
        const adminGlobal = await httpRequest<Page<ActivityLogEntry>>(
          'GET',
          '/activities',
          'admin',
        );
        expect(adminGlobal.statusCode).toBe(200);
        expect(
          adminGlobal.body.items.some((i) => i.id === taskAActivity._id),
        ).toBe(true);
        expect(
          adminGlobal.body.items.some((i) => i.id === taskBActivity._id),
        ).toBe(true);
        expect(
          adminGlobal.body.items.some((i) => i.id === rawEventId),
        ).toBe(true);

        const adminUndefined = await httpRequest<Page<ActivityLogEntry>>(
          'GET',
          '/activities?kind=undefined',
          'admin',
        );
        expect(adminUndefined.statusCode).toBe(200);
        expect(
          adminUndefined.body.items.every((i) => i.kind === 'undefined'),
        ).toBe(true);
        expect(
          adminUndefined.body.items.find((i) => i.id === rawEventId)?.data,
        ).toEqual({ detail: 'raw-unstructured-payload' });

        // Crafted query param: ?kind=undefined on project route cannot weaken kind=defined (400)
        const craftedKind = await httpRequest(
          'GET',
          `/projects/${projectA.id}/activities?kind=undefined`,
          'member',
        );
        expect(craftedKind.statusCode).toBe(400);

        // Crafted query param: ?projectId=<projectB> on Project A route cannot switch project
        const craftedProject = await httpRequest<Page<ActivityLogEntry>>(
          'GET',
          `/projects/${projectA.id}/activities?projectId=${projectB.id}`,
          'member',
        );
        if (craftedProject.statusCode === 200) {
          expect(
            craftedProject.body.items.every(
              (i) => i.scope?.projectId === projectA.id,
            ),
          ).toBe(true);
          expect(
            craftedProject.body.items.some((i) => i.id === taskBActivity._id),
          ).toBe(false);
        } else {
          expect(craftedProject.statusCode).toBe(400);
        }

        // Crafted cursor replay: cursor from Project B replayed on Project A -> 400 (via F5 fix, NOT 503!)
        const adminProjectBPage = await httpRequest<Page<ActivityLogEntry>>(
          'GET',
          `/projects/${projectB.id}/activities?limit=1`,
          'admin',
        );
        expect(adminProjectBPage.statusCode).toBe(200);
        if (adminProjectBPage.body.pageInfo.nextCursor) {
          const replayed = await httpRequest(
            'GET',
            `/projects/${projectA.id}/activities?limit=1&cursor=${encodeURIComponent(
              adminProjectBPage.body.pageInfo.nextCursor,
            )}`,
            'member',
          );
          expect(replayed.statusCode).toBe(400);
        }

        // Also test F5 directly through HTTP project route: reversed from > to -> 400 (NOT 503)
        const reversedDates = await httpRequest(
          'GET',
          `/projects/${projectA.id}/activities?from=2026-12-10T00:00:00.000Z&to=2026-12-01T00:00:00.000Z`,
          'member',
        );
        expect(reversedDates.statusCode).toBe(400);

        // ===================================================================
        // Scenario 4: Duplicate delivery -> 1 row, 0 DLQ.
        // ===================================================================
        await followUpRabbit.publishEvent(rawEvent, { exchange });
        await delay(250);
        expect(
          await activities.countDocuments({ _id: rawEventId as any }),
        ).toBe(1);
        expect(
          await amqpChannel!.get(`${activityQueue}.dlq`, { noAck: true }),
        ).toBe(false);

        // ===================================================================
        // Scenario 6: Stable keyset pagination over out-of-order occurredAt
        // (and tie) through real HTTP GET /activities (no total).
        // ===================================================================
        const ooId1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
        const ooId2a = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
        const ooId2b = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
        const ooId3 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3';
        const ooEvents: Array<[string, string]> = [
          [ooId2a, '2026-12-01T10:02:00.000Z'],
          [ooId1, '2026-12-01T10:01:00.000Z'],
          [ooId3, '2026-12-01T10:03:00.000Z'],
          [ooId2b, '2026-12-01T10:02:00.000Z'],
        ];
        for (const [id, occurredAt] of ooEvents) {
          await followUpRabbit.publishEvent(
            {
              id,
              type: 'audit',
              action: 'raw_ping',
              version: 1,
              source: 'w-external-tool',
              occurredAt,
              correlationId: `corr-${id}`,
              actor: { type: 'system', id: 'w-external-tool' },
              data: { id },
            },
            { exchange },
          );
        }
        await until(
          async () =>
            (await activities.countDocuments({
              _id: { $in: [ooId1, ooId2a, ooId2b, ooId3] as any },
            })) === 4,
        );

        const p1 = await httpRequest<Page<ActivityLogEntry>>(
          'GET',
          '/activities?from=2026-12-01T00:00:00.000Z&to=2026-12-01T23:59:59.999Z&limit=2',
          'admin',
        );
        expect(p1.statusCode).toBe(200);
        expect(Object.hasOwn(p1.body.pageInfo, 'total')).toBe(false);
        expect(p1.body.items.map((i) => i.id)).toEqual([ooId3, ooId2b]);
        expect(p1.body.pageInfo.hasNext).toBe(true);

        const p2 = await httpRequest<Page<ActivityLogEntry>>(
          'GET',
          `/activities?from=2026-12-01T00:00:00.000Z&to=2026-12-01T23:59:59.999Z&limit=2&cursor=${encodeURIComponent(
            p1.body.pageInfo.nextCursor!,
          )}`,
          'admin',
        );
        expect(p2.statusCode).toBe(200);
        expect(p2.body.items.map((i) => i.id)).toEqual([ooId2a, ooId1]);
        expect(p2.body.pageInfo.hasNext).toBe(false);
      } finally {
        await followUpApp.close();
        await amqpChannel!.deleteQueue(consumerQueue).catch(() => undefined);
        await amqpChannel!
          .deleteQueue(`${consumerQueue}.dlq`)
          .catch(() => undefined);
        await amqpChannel!
          .deleteQueue(`${consumerQueue}.retry.200ms`)
          .catch(() => undefined);
        await amqpChannel!
          .deleteExchange(`${consumerQueue}.dlx`)
          .catch(() => undefined);
      }
    },
    90_000,
  );

  it(
    'records timesheet.submitted, task.review_requested, and project.manager_changed in activity log while approval uses commands without manual approval bindings',
    async () => {
      const activities = mongoConn!.db!.collection(activityCollection);

      // Catch-all binding on activityQueue only (approval uses direct commands, never bound to pm.events).
      await amqpChannel!.bindQueue(activityQueue, exchange, '#');

      // 1. Setup Project Gamma and log time, then submit project timesheet
      const projCRes = await httpRequest('POST', '/projects', 'admin', {
        key: 'AL5C',
        name: 'Project Gamma',
        managerId,
      });
      expect(projCRes.statusCode).toBe(201);
      const projectC = projCRes.body;

      const addMemRes = await httpRequest(
        'POST',
        `/projects/${projectC.id}/members`,
        'manager',
        { userId: memberId },
      );
      expect(addMemRes.statusCode).toBe(201);

      const taskCRes = await httpRequest(
        'POST',
        `/projects/${projectC.id}/tasks`,
        'manager',
        { title: 'Gamma Review Task', assigneeId: memberId },
      );
      expect(taskCRes.statusCode).toBe(201);
      const taskC = taskCRes.body;

      const logRes = await httpRequest('POST', '/me/time-entries', 'member', {
        projectId: projectC.id,
        taskId: taskC.id,
        workDate: '2026-11-30',
        durationMinutes: 60,
      });
      expect(logRes.statusCode).toBe(201);

      const tsRes = await httpRequest(
        'POST',
        `/projects/${projectC.id}/timesheets/2026-11-30/submit`,
        'manager',
      );
      expect(tsRes.statusCode).toBe(200);
      expect(tsRes.body.status).toBe('submitted');
      const submittedTs = tsRes.body;

      const tsActivity = await until(async () =>
        activities.findOne({
          type: 'timesheet',
          action: 'submitted',
          'target.id': submittedTs.id,
        }),
      );
      expect(tsActivity.kind).toBe('defined');
      expect(tsActivity.actor).toEqual({
        type: 'user',
        id: managerId,
        label: 'Alice Manager',
        username: 'alice.pm',
      });
      expect(tsActivity.target).toEqual({
        type: 'timesheet',
        id: submittedTs.id,
        label: 'Timesheet Project Gamma tuần 2026-11-30',
      });
      expect(tsActivity.scope).toEqual({
        projectId: projectC.id,
        label: 'Project Gamma',
      });
      expect(Object.hasOwn(tsActivity, 'data')).toBe(false);

      const adminTsActivities = await httpRequest<Page<ActivityLogEntry>>(
        'GET',
        '/activities?type=timesheet&action=submitted',
        'admin',
      );
      expect(adminTsActivities.statusCode).toBe(200);
      expect(
        adminTsActivities.body.items.some((i) => i.id === tsActivity._id),
      ).toBe(true);

      // 2. task.review_requested
      for (const status of ['in_progress', 'in_review']) {
        const stRes = await httpRequest(
          'POST',
          `/tasks/${taskC.id}/status`,
          'member',
          { status },
        );
        expect(stRes.statusCode).toBe(200);
      }

      const reviewActivity = await until(async () =>
        activities.findOne({
          type: 'task',
          action: 'review_requested',
          'target.id': taskC.id,
        }),
      );
      expect(reviewActivity.kind).toBe('defined');
      expect(reviewActivity.actor).toEqual({
        type: 'user',
        id: memberId,
        label: 'Bob Member',
        username: 'member.bob',
      });
      expect(reviewActivity.target).toEqual({
        type: 'task',
        id: taskC.id,
        label: 'Gamma Review Task',
      });
      expect(reviewActivity.scope).toEqual({
        projectId: projectC.id,
        label: 'Project Gamma',
      });
      expect(Object.hasOwn(reviewActivity, 'data')).toBe(false);

      // Confirm approval.create_request command routed to w-manage-approval without manual bindings.
      await until(async () => {
        const inboxRes = await httpRequest<Page<{ subject?: { id?: string } }>>(
          'GET',
          '/approvals?subjectType=task',
          'manager',
        );
        return (
          inboxRes.statusCode === 200 &&
          inboxRes.body.items.some((item) => item.subject?.id === taskC.id)
        );
      });

      // 3. project.manager_changed
      const mgrRes = await httpRequest(
        'PUT',
        `/projects/${projectC.id}/manager`,
        'admin',
        { userId: memberId },
      );
      expect(mgrRes.statusCode).toBe(200);

      const managerChangedActivity = await until(async () =>
        activities.findOne({
          type: 'project',
          action: 'manager_changed',
          'target.id': projectC.id,
        }),
      );
      expect(managerChangedActivity.kind).toBe('defined');
      expect(managerChangedActivity.actor.type).toBe('user');
      expect(managerChangedActivity.actor.id).toBe(adminId);
      expect(managerChangedActivity.target).toEqual({
        type: 'project',
        id: projectC.id,
        label: 'Project Gamma',
      });
      expect(managerChangedActivity.scope).toEqual({
        projectId: projectC.id,
        label: 'Project Gamma',
      });
      expect(Object.hasOwn(managerChangedActivity, 'data')).toBe(false);

      // Confirm approval.reassign_approvers command updated approver to member without manual bindings.
      await until(async () => {
        const newPmInbox = await httpRequest<
          Page<{ subject?: { id?: string } }>
        >('GET', '/approvals?subjectType=task', 'member');
        return (
          newPmInbox.statusCode === 200 &&
          newPmInbox.body.items.some((item) => item.subject?.id === taskC.id)
        );
      });
      const oldPmInbox = await httpRequest<Page<{ subject?: { id?: string } }>>(
        'GET',
        '/approvals?subjectType=task',
        'manager',
      );
      expect(
        oldPmInbox.body.items.some((item) => item.subject?.id === taskC.id),
      ).toBe(false);

      const projectCActivities = await httpRequest<Page<ActivityLogEntry>>(
        'GET',
        `/projects/${projectC.id}/activities`,
        'member',
      );
      expect(projectCActivities.statusCode).toBe(200);
      expect(
        projectCActivities.body.items.some((i) => i.id === tsActivity._id),
      ).toBe(true);
      expect(
        projectCActivities.body.items.some((i) => i.id === reviewActivity._id),
      ).toBe(true);
      expect(
        projectCActivities.body.items.some(
          (i) => i.id === managerChangedActivity._id,
        ),
      ).toBe(true);

      const adminAllActivities = await httpRequest<Page<ActivityLogEntry>>(
        'GET',
        '/activities?limit=50',
        'admin',
      );
      expect(adminAllActivities.statusCode).toBe(200);
      for (const id of [
        tsActivity._id,
        reviewActivity._id,
        managerChangedActivity._id,
      ]) {
        expect(adminAllActivities.body.items.some((i) => i.id === id)).toBe(
          true,
        );
      }

      expect(
        await amqpChannel!.get(`${activityQueue}.dlq`, { noAck: true }),
      ).toBe(false);
      expect(
        await amqpChannel!.get(`${approvalQueue}.dlq`, { noAck: true }),
      ).toBe(false);
    },
    60_000,
  );
});
