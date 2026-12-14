import { createAllTestIndexes } from '../../../index-fixtures';
import assert from 'node:assert/strict';
import { createDefaultTypes, type WithDefaultType } from './default-types';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { acquireTestInfra, type TestInfraScope } from '@lib-infrastructure/jest-preset/test-infra';
import { startFakeJwks, type FakeJwks } from '@lib-infrastructure/keycloak/testing';
import { startKeycloakAdminDouble } from './keycloak-admin-double';

const appDir = path.resolve(__dirname, '../../../../apps/w-resource-management');
const precheckConfigPath = path.resolve(
  __dirname,
  '../../../../config/w-manage-approval/precheck.json',
);
const sibling = (name) => path.resolve(appDir, '..', name);
const gatewayRequire = createRequire(
  path.join(sibling('api-gateway'), 'package.json'),
);
const amqp = require('amqplib');

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function until(check, description, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      /* Dependencies may still be starting. */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`Timed out waiting for ${description}`);
}

export async function startResourceStack({
  onMismatch,
  withActivityLog = false,
  withApproval = true,
  withFiles = false,
  suite,
}: {
  onMismatch?: (difference: any) => void;
  withActivityLog?: boolean;
  withApproval?: boolean;
  withFiles?: boolean;
  suite?: string;
} = {}) {
  const realm = `resource-test-${randomUUID()}`;
  const exchange = `${realm}.events`;
  const resourceQueue = `${realm}-resource`;
  const approvalQueue = `${realm}-approval`;
  const activityQueue = `${realm}-activity`;
  const fileQueue = `${realm}-file`;
  let infra: TestInfraScope | undefined;
  let auth: FakeJwks | undefined;
  let directory: Awaited<ReturnType<typeof startKeycloakAdminDouble>> | undefined;
  let rabbitUri: string;
  const children = [];
  const outputs = new Map();
  const users = {};
  let collecting = false;
  let lastRequest;
  let registry, gateway, http, approvalStarted = false;

  async function close() {
    const errors = [];
    const cleanup = async (action) => {
      try {
        await action();
      } catch (error) {
        errors.push(error);
      }
    };
    if (http) await cleanup(() => http.close());
    if (gateway) {
      gateway.discovery.close();
      await cleanup(() => gateway.transport.close());
    }
    for (const child of children.reverse())
      if (child.exitCode === null && child.signalCode === null) {
        await cleanup(async () => {
          const exited = once(child, 'exit');
          child.kill('SIGTERM');
          const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
          try {
            await exited;
          } finally {
            clearTimeout(timer);
          }
        });
      }
    if (registry) await cleanup(() => registry.close());
    await cleanup(() => directory?.close());
    await cleanup(() => infra?.cleanup());
    await cleanup(() => auth?.close());
    if (errors.length)
      throw new AggregateError(errors, 'Disposable E2E cleanup failed');
  }

  let withType: WithDefaultType = (_method, _url, body) => body;
  async function request(
    method,
    url,
    actor,
    body,
    status = 200,
    code,
    headers = {},
  ) {
    const response = await http.inject({
      method,
      url,
      headers: {
        ...(actor ? { authorization: `Bearer ${users[actor].token}` } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { payload: withType(method, url, body) }),
    });
    // Keep reproduction data useful without printing JWTs or authentication headers.
    lastRequest = {
      method,
      url,
      actor,
      body,
      idempotencyKey: headers['idempotency-key'],
      expectedStatus: status,
      expectedCode: code,
      actualStatus: response.statusCode,
      response: response.body,
    };
    const value = response.statusCode === 204 ? undefined : response.json();
    if (collecting && onMismatch) {
      if (response.statusCode !== status || (code && value?.code !== code))
        onMismatch(lastRequest);
    } else {
      assert.equal(response.statusCode, status, JSON.stringify(lastRequest));
      if (code) assert.equal(value?.code, code, JSON.stringify(lastRequest));
    }
    return value;
  }
  try {
    infra = await acquireTestInfra({
      project: 'w-resource-management', suite: suite ?? (withActivityLog ? 'approval-migration-e2e' : withApproval ? 'resource-e2e' : 'event-publishing-e2e'),
      services: withFiles ? ['mongo', 'rabbitmq', 'minio'] : ['mongo', 'rabbitmq'],
    });
    auth = await startFakeJwks({ realm });
    rabbitUri = infra.rabbitmq!.uri;
    const dbUri = new URL(infra.mongo!.uri);
    // Services create no indexes (w-index-generator does); the stack creates the ones its scenarios rely on.
    await createAllTestIndexes(dbUri.toString());
    async function rawRequest(
      method: string,
      url: string,
      actor?: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) {
      const response = await http.inject({
        method,
        url,
        headers: {
          ...(actor ? { authorization: `Bearer ${users[actor].token}` } : {}),
          ...headers,
        },
        ...(body === undefined ? {} : { payload: withType(method, url, body) }),
      });
      return {
        statusCode: response.statusCode,
        body: response.statusCode === 204 || !response.body ? undefined : response.json(),
      };
    }

    const actors = ['admin', 'senior', 'senior2', 'memberA', 'memberB', 'memberC'];
    const seed = actors.map((actor) => ({
      id: randomUUID(), username: `e2e-${actor.toLowerCase()}`,
      email: `${actor.toLowerCase()}@example.invalid`,
      firstName: actor, lastName: 'Resource', enabled: true, emailVerified: true,
    }));
    directory = await startKeycloakAdminDouble(realm, seed);
    const keycloak = directory.url;
    for (const [index, actor] of actors.entries()) {
      users[actor] = { id: seed[index].id, token: auth.signToken({ sub: seed[index].id }) };
    }
    const { createRegistryApp } =
      await import('../../../../apps/service-discovery/dist/create-app.js');
    const registryPort = Number(process.env.RESOURCE_E2E_REGISTRY_PORT ?? (await freePort()));
    registry = await createRegistryApp(
      { config: { port: registryPort, leaseTtlMs: 5000, bodyLimit: '64kb' } },
      false,
    );
    await registry.listen(registryPort, '127.0.0.1');
    const registryUrl = `http://127.0.0.1:${registryPort}`;
    const environment = {
      ...process.env,
      NODE_ENV: 'test',
      HEALTH_HOST: '127.0.0.1',
      SERVICE_ADVERTISE_HOST: '127.0.0.1',
      REGISTRY_URL: registryUrl,
      MONGODB_URI: dbUri.toString(),
      APP_TIMEZONE: 'Asia/Ho_Chi_Minh',
      KEYCLOAK_URL: keycloak,
      KEYCLOAK_REALM: realm,
      KEYCLOAK_ISSUER: auth.issuer,
      KEYCLOAK_CLIENT_ID: 'identity-service',
      KEYCLOAK_CLIENT_SECRET: 'dev-identity-secret',
      RABBITMQ_URI: rabbitUri,
      RABBITMQ_QUEUE: realm,
      RABBITMQ_EXCHANGE: exchange,
      RABBITMQ_DLX: `${realm}.dlx`,
      RABBITMQ_DLQ: `${realm}.dlq`,
      RABBITMQ_RETRY_DELAYS_MS: 'none',
      USERS_COLLECTION: 'users',
      USERS_ID_FIELD: 'keycloakUserId',
      BOOTSTRAP_ADMIN_USER_ID: users.admin.id,
    };
    async function startWorker(name: string, hostKey: string) {
      const port = await freePort();
      const healthPort = await freePort();
      const directory = sibling(name);
      const serviceQueue =
        name === 'w-resource-management'
          ? resourceQueue
          : name === 'w-manage-approval'
            ? approvalQueue
            : name === 'w-activity-log'
              ? activityQueue
              : name === 'w-file-management' ? fileQueue : undefined;
      if (name === 'w-manage-approval') approvalStarted = true;
      const child = spawn(
        process.execPath,
        [path.join(directory, 'dist/main.js')],
        {
          cwd: directory,
          env: {
            ...environment,
            PORT: String(port),
            HEALTH_PORT: String(healthPort),
            [hostKey]: '127.0.0.1',
            SERVICE_NAME: name,
            SERVICE_INSTANCE_ID: `${realm}-${name}`,
            ...(name === 'w-file-management' ? {
              FILE_BUCKET: infra.minio!.bucket, FILE_MAX_SIZE_BYTES: '32',
              FILE_MAX_FILES_PER_OWNER: '3', FILE_ALLOWED_MIME_TYPES: 'image/png,application/pdf,text/plain',
              FILE_INLINE_MIME_TYPES: 'image/png', FILE_OWNER_DELETED_EVENTS: 'task.deleted=task:taskId',
              MINIO_ENDPOINT: infra.minio!.endpoint, MINIO_PUBLIC_URL: infra.minio!.endpoint,
              MINIO_ACCESS_KEY: infra.minio!.accessKey, MINIO_SECRET_KEY: infra.minio!.secretKey, MINIO_REGION: infra.minio!.region,
            } : {}),
            ...(name === 'w-resource-management'
              ? { RABBITMQ_COMMAND_TARGETS: `w-manage-approval=${approvalQueue}` }
              : {}),
            ...(name === 'w-manage-approval'
              ? {
                  APPROVAL_PRECHECK_CONFIG: precheckConfigPath,
                  APPROVAL_STATUS_CALLERS: 'system:w-resource-management',
                }
              : {}),
            ...(serviceQueue
              ? {
                  RABBITMQ_QUEUE: serviceQueue,
                  RABBITMQ_DLX: `${serviceQueue}.dlx`,
                  RABBITMQ_DLQ: `${serviceQueue}.dlq`,
                }
              : {}),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      children.push(child);
      outputs.set(name, '');
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) =>
          outputs.set(name, (outputs.get(name) + chunk).slice(-12000)),
        );
      await until(
        async () => {
          assert.equal(
            child.exitCode,
            null,
            `${name} exited: ${outputs.get(name)}`,
          );
          return (
            await fetch(`http://127.0.0.1:${healthPort}/health/ready`, {
              signal: AbortSignal.timeout(1000),
            })
          ).ok;
        },
        `${name} ready; ${outputs.get(name)}`,
      );
    }
    const workers = [
      ['w-identity', 'IDENTITY_HOST'],
      ['w-authorization', 'AUTHORIZATION_HOST'],
      ['w-resource-management', 'RESOURCE_HOST'],
      ...(withApproval ? [['w-manage-approval', 'APPROVAL_HOST']] : []),
      ...(withActivityLog ? [['w-activity-log', 'ACTIVITY_LOG_HOST']] : []),
      ...(withFiles ? [['w-file-management', 'FILE_MANAGEMENT_HOST']] : []),
    ];
    for (const [name, hostKey] of workers) {
      await startWorker(name, hostKey);
    }
    // Activity log consumes events via catch-all binding; approval uses direct commands (no manual approval bindings).
    const bindBroker = await amqp.connect(rabbitUri);
    try {
      const bindChannel = await bindBroker.createChannel();
      try {
        await bindChannel.assertExchange(exchange, 'topic', { durable: true });
        if (withFiles) await bindChannel.bindQueue(fileQueue, exchange, 'task.deleted');
        if (withActivityLog) {
          await bindChannel.bindQueue(activityQueue, exchange, '#');
        }
      } finally {
        await bindChannel.close();
      }
    } finally {
      await bindBroker.close();
    }
    const { buildGateway } = gatewayRequire('./dist/gateway/bootstrap.js');
    const { createGatewayApp } = gatewayRequire('./dist/create-app.js');
    gateway = await buildGateway({
      project: 'identity',
      auth: { issuer: auth.issuer, audience: 'w-identity' },
      authz: { cacheTtlMs: 1, cacheMaxEntries: 100 },
      specPath: path.join(sibling('api-gateway'), 'specs/identity/openapi.yml'),
      specsDir: path.join(sibling('api-gateway'), 'specs'),
      discovery: { url: registryUrl, pollIntervalMs: 100 },
      rpcTimeoutMs: 10000,
      bodyLimit: 1048576,
      failoverMaxAttempts: 1,
      port: 0,
    });
    for (const operation of [
      'identity.me.get',
      'authorization.access.resolve',
      'resource.projects.list',
      ...(withApproval ? ['approval.inbox.list'] : []),
      ...(withActivityLog ? ['activity.list'] : []),
    ])
      await until(
        async () => (await gateway.discovery.resolve(operation)).length === 1,
        `registry registration for ${operation}`,
      );
    async function startApproval() {
      if (approvalStarted) return;
      await startWorker('w-manage-approval', 'APPROVAL_HOST');
      for (const operation of [
        'approval.inbox.list',
        'approval.approve',
        'approval.reject',
      ]) {
        await until(
          async () => (await gateway.discovery.resolve(operation)).length === 1,
          `registry registration for ${operation}`,
        );
      }
    }
    http = await createGatewayApp(gateway);
    await http.init();
    // Role assignments go through the gateway, never directly into Mongo.
    for (const actor of ['senior', 'senior2', 'memberA', 'memberB', 'memberC'])
      await request('PUT', `/users/${users[actor].id}/role`, 'admin', {
        roleKey:
          actor === 'senior' || actor === 'senior2'
            ? 'senior-manager'
            : 'member',
      });
    withType = await createDefaultTypes((url, body) =>
      rawRequest('POST', url, 'admin', body),
    );
    collecting = true;
    return {
      users,
      request,
      rawRequest,
      close,
      startApproval,
      mongoUri: dbUri.toString(),
      rabbitUri,
      exchange,
      resourceQueue,
      approvalQueue,
      activityQueue: withActivityLog ? activityQueue : undefined,
      fileQueue, minio: infra.minio, rabbitManagement: infra.rabbitmq,
      get lastRequest() {
        return lastRequest;
      },
    };
  } catch (error) {
    const diagnostics = [...outputs]
      .map(([name, output]) => `${name}: ${output}`)
      .join('\n');
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `E2E setup failed\n${diagnostics}`,
      );
    }
    throw new Error(`E2E setup failed: ${error.message}\n${diagnostics}`, {
      cause: error,
    });
  }
}
