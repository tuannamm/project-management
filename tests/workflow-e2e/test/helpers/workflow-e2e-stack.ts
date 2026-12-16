import { ServiceRpcClient } from '@org/service-discovery-client';
import assert from 'node:assert/strict';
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
import { createAllTestIndexes } from '../../../index-fixtures';
import { WORKFLOW_TEST_INDEXES } from '../../../../apps/w-manage-workflow/test/index-specs';
import { startKeycloakAdminDouble } from '../../../resource-e2e/test/helpers/keycloak-admin-double';
import {
  createDefaultTypes,
  type WithDefaultType,
} from '../../../resource-e2e/test/helpers/default-types';

export const actors = [
  'admin',
  'senior',
  'pm',
  'normal',
  'departingPm',
  'compensation',
  'validation',
  'duplicate',
  'gateway',
  'restart',
  'replacement1',
  'replacement2',
  'requester',
  'lostResult',
  'expiredCommand',
  'disabledStart',
  'partialPm',
  'stepFailDisable',
  'stepFailTasks',
  'inactiveTargetPm',
  'movedTasks',
  'inactiveOldPm',
  'stepFailWithdraw',
  'uncertainTimeout',
  'inflightExpiry',
  'cancelRedrive',
  'cancelBusyRetry',
] as const;
export type Actor = (typeof actors)[number];
export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export async function until<T>(
  read: () => Promise<T | false | null | undefined>,
  label: string,
  timeout = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `Timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ''}`,
  );
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function startWorkflowStack() {
  const repo = path.resolve(__dirname, '../../../..');
  const apps = path.join(repo, 'apps');
  const realm = `workflow-e2e-${randomUUID().slice(0, 8)}`;
  const children = new Map<string, ChildProcess>();
  const logs = new Map<string, string>();
  const configs = new Map<string, Record<string, string>>();
  let infra: TestInfraScope | undefined;
  let jwks: FakeJwks | undefined;
  let directory:
    Awaited<ReturnType<typeof startKeycloakAdminDouble>> | undefined;
  let mongo: Connection | undefined;
  let rabbit: amqp.ChannelModel | undefined;
  let channel: amqp.ConfirmChannel | undefined;
  let workflowRpc: ServiceRpcClient | undefined;
  let runtime: any;
  let gateway: any;
  const heldPatterns = new Set<string>();
  const heldCommands: any[] = [];
  const receivedResults: any[] = [];

  async function stop(name: string) {
    const child = children.get(name);
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }
  async function start(name: string) {
    const existing = children.get(name);
    if (existing && existing.exitCode === null && existing.signalCode === null)
      return;
    const env = configs.get(name)!;
    const child = spawn(
      process.execPath,
      [path.join(apps, name, 'dist/main.js')],
      {
        cwd: path.join(apps, name),
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.set(name, child);
    for (const stream of [child.stdout!, child.stderr!])
      stream.on('data', (chunk) =>
        logs.set(name, ((logs.get(name) ?? '') + chunk).slice(-20_000)),
      );
    await until(
      async () => {
        assert.equal(child.exitCode, null, `${name} exited: ${logs.get(name)}`);
        return (
          await fetch(`http://127.0.0.1:${env.HEALTH_PORT}/health/ready`, {
            signal: AbortSignal.timeout(1_000),
          })
        ).ok;
      },
      `${name} ready`,
      30_000,
    );
    if (runtime && name === 'w-manage-workflow') {
      await until(
        async () =>
          (await runtime.discovery.resolve('workflow.offboarding.start'))
            .length === 1,
        'gateway discovery w-manage-workflow',
      );
    }
  }
  const diagnostics = () =>
    [...logs].map(([name, output]) => `[${name}]\n${output}`).join('\n');
  async function close() {
    const errors: unknown[] = [];
    const safe = async (action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (error) {
        errors.push(error);
      }
    };
    if (gateway) await safe(() => gateway.close());
    workflowRpc?.close();
    runtime?.discovery?.close();
    if (runtime?.transport) await safe(() => runtime.transport.close());
    for (const name of [...children.keys()].reverse())
      await safe(() => stop(name));
    if (channel) await safe(() => channel!.close());
    if (rabbit) await safe(() => rabbit!.close());
    if (mongo) await safe(() => mongo!.close());
    if (directory) await safe(() => directory!.close());
    if (infra) await safe(() => infra!.cleanup());
    if (jwks) await safe(() => jwks!.close());
    if (errors.length)
      throw new AggregateError(errors, 'Workflow E2E cleanup failed');
  }

  try {
    jwks = await startFakeJwks({ host: '0.0.0.0', realm });
    const dockerJwks = new URL(jwks.jwksUrl);
    dockerJwks.hostname = 'host.docker.internal';
    infra = await acquireTestInfra({
      project: 'workflow-e2e',
      suite: 'offboarding',
      services: ['mongo', 'rabbitmq', 'centrifugo'],
      centrifugo: {
        jwksUrl: dockerJwks.toString(),
        issuer: jwks.issuer,
        audience: 'w-identity',
      },
    });
    await createAllTestIndexes(infra.mongo!.uri, WORKFLOW_TEST_INDEXES);
    const seed = actors.map((actor) => ({
      id: randomUUID(),
      username: actor.toLowerCase(),
      enabled: true,
      emailVerified: true,
      email: `${actor.toLowerCase()}@example.invalid`,
      firstName: actor,
      lastName: 'WorkflowE2E',
    }));
    directory = await startKeycloakAdminDouble(realm, [seed[0]]);
    const users = Object.fromEntries(
      actors.map((actor, index) => [
        actor,
        { id: seed[index].id, token: jwks!.signToken({ sub: seed[index].id }) },
      ]),
    ) as Record<Actor, { id: string; token: string }>;
    const registryPort = await freePort();
    const registryUrl = `http://127.0.0.1:${registryPort}`;
    const discovery = spawn(
      process.execPath,
      [path.join(apps, 'service-discovery/dist/main.js')],
      {
        cwd: path.join(apps, 'service-discovery'),
        env: {
          ...process.env,
          PORT: String(registryPort),
          REGISTRY_LEASE_TTL_MS: '30000',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.set('service-discovery', discovery);
    for (const stream of [discovery.stdout!, discovery.stderr!])
      stream.on('data', (chunk) =>
        logs.set(
          'service-discovery',
          ((logs.get('service-discovery') ?? '') + chunk).slice(-20_000),
        ),
      );
    await until(
      async () => (await fetch(`${registryUrl}/health`)).ok,
      'discovery ready',
    );
    const common = {
      NODE_ENV: 'test',
      HEALTH_HOST: '127.0.0.1',
      SERVICE_ADVERTISE_HOST: '127.0.0.1',
      REGISTRY_URL: registryUrl,
      MONGODB_URI: infra.mongo!.uri,
      APP_TIMEZONE: 'Asia/Ho_Chi_Minh',
      KEYCLOAK_URL: directory.url,
      KEYCLOAK_REALM: realm,
      KEYCLOAK_ISSUER: jwks.issuer,
      KEYCLOAK_CLIENT_ID: 'identity-service',
      KEYCLOAK_CLIENT_SECRET: 'dev-identity-secret',
      RABBITMQ_URI: infra.rabbitmq!.uri,
      RABBITMQ_EXCHANGE: 'pm.events',
      RABBITMQ_RETRY_DELAYS_MS: 'none',
      USERS_COLLECTION: 'users',
      USERS_ID_FIELD: 'keycloakUserId',
      BOOTSTRAP_ADMIN_USER_ID: users.admin.id,
    };
    const workers: [string, string, Record<string, string>][] = [
      ['w-identity', 'IDENTITY_HOST', {}],
      ['w-authorization', 'AUTHORIZATION_HOST', {}],
      ['w-resource-management', 'RESOURCE_HOST', {}],
      [
        'w-manage-approval',
        'APPROVAL_HOST',
        {
          APPROVAL_PRECHECK_CONFIG: path.join(
            repo,
            'config/w-manage-approval/precheck.json',
          ),
          APPROVAL_STATUS_CALLERS: 'system:w-resource-management',
        },
      ],
      [
        'w-notification',
        'NOTIFICATION_HOST',
        {
          NOTIFICATION_COLLECTION: 'notifications',
          NOTIFICATION_LOCALES: 'vi,en',
          NOTIFICATION_TEMPLATES_PATH: path.join(
            repo,
            'config/w-notification/templates.json',
          ),
          NOTIFICATION_RULES_PATH: path.join(
            repo,
            'config/w-notification/rules.json',
          ),
          CENTRIFUGO_API_URL: `${infra.centrifugo!.httpUrl}/api`,
          CENTRIFUGO_API_KEY: infra.centrifugo!.apiKey,
          CENTRIFUGO_CHANNEL_PREFIX: '#',
        },
      ],
      ['w-activity-log', 'ACTIVITY_LOG_HOST', {}],
      [
        'w-manage-workflow',
        'WORKFLOW_HOST',
        {
          RABBITMQ_COMMAND_TARGETS: [
            `w-identity=${realm}.identity`,
            `w-resource-management=${realm}.resource`,
            `w-authorization=${realm}.authorization`,
            `w-manage-approval=${realm}.approval`,
          ].join(','),
        },
      ],
    ];
    for (const [name, host, extra] of workers) {
      configs.set(name, {
        ...common,
        PORT: String(await freePort()),
        HEALTH_PORT: String(await freePort()),
        [host]: '127.0.0.1',
        SERVICE_NAME: name,
        SERVICE_INSTANCE_ID: `${realm}-${name}`,
        RABBITMQ_QUEUE: name,
        RABBITMQ_DLX: `${name}.dlx`,
        RABBITMQ_DLQ: `${name}.dlq`,
        ...extra,
      });
      await start(name);
    }
    rabbit = await amqp.connect(infra.rabbitmq!.uri);
    rabbit.on('error', () => undefined);
    channel = await rabbit.createConfirmChannel();
    channel.on('error', () => undefined);
    for (const [proxy, target] of [
      [`${realm}.identity`, 'w-identity'],
      [`${realm}.resource`, 'w-resource-management'],
      [`${realm}.authorization`, 'w-authorization'],
      [`${realm}.approval`, 'w-manage-approval'],
    ]) {
      await channel.assertQueue(proxy, { durable: true });
      await channel.consume(proxy, (message) => {
        if (!message) return;
        const envelope = JSON.parse(message.content.toString()).data;
        if (heldPatterns.has(envelope.pattern)) heldCommands.push(envelope);
        else channel!.sendToQueue(target, message.content, message.properties);
        channel!.ack(message);
      });
    }
    const resultQueue = `${realm}.fault-results`;
    await channel.assertQueue(resultQueue, { durable: true });
    for (const pattern of [
      'identity.#',
      'resource.#',
      'authorization.#',
      'approval.#',
    ])
      await channel.bindQueue(resultQueue, 'pm.events', pattern);
    await channel.consume(resultQueue, (message) => {
      if (!message) return;
      const envelope = JSON.parse(message.content.toString()).data;
      if (envelope?.action?.endsWith('_result')) receivedResults.push(envelope);
      channel!.ack(message);
    });
    for (const pattern of [
      'workflow.completed',
      'workflow.compensated',
      'workflow.compensation_incomplete',
    ])
      await channel.bindQueue('w-notification', 'pm.events', pattern);
    await channel.bindQueue('w-activity-log', 'pm.events', '#');
    mongo = await createConnection(infra.mongo!.uri).asPromise();
    workflowRpc = new ServiceRpcClient({ registryUrl, rpcTimeoutMs: 10_000 });
    const gatewayRequire = createRequire(
      path.join(apps, 'api-gateway/package.json'),
    );
    runtime = await gatewayRequire('./dist/gateway/bootstrap.js').buildGateway({
      project: 'identity',
      auth: { issuer: jwks.issuer, audience: 'w-identity' },
      authz: { cacheTtlMs: 1, cacheMaxEntries: 100 },
      specPath: path.join(apps, 'api-gateway/specs/identity/openapi.yml'),
      specsDir: path.join(apps, 'api-gateway/specs'),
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
      'workflow.offboarding.start',
      'workflow.list',
      'workflow.get',
      'activity.list',
    ])
      await until(
        async () => (await runtime.discovery.resolve(operation)).length === 1,
        `discovery ${operation}`,
      );
    gateway = await gatewayRequire('./dist/create-app.js').createGatewayApp(
      runtime,
    );
    await gateway.init();
    let withType: WithDefaultType = (_method, _url, body) => body;
    async function http(
      method: Method,
      url: string,
      actor: Actor = 'admin',
      payload?: unknown,
    ) {
      const response = await gateway.inject({
        method,
        url,
        headers: {
          authorization: `Bearer ${users[actor].token}`,
          'x-request-id': randomUUID(),
        },
        ...(payload === undefined
          ? {}
          : { payload: withType(method, url, payload) }),
      });
      return {
        statusCode: response.statusCode as number,
        body:
          response.statusCode === 204 || !response.body
            ? undefined
            : response.json(),
      };
    }
    for (const actor of actors) {
      if (actor !== 'admin') {
        const created = await http('POST', '/users', 'admin', {
          username: actor.toLowerCase(),
          email: `${actor.toLowerCase()}@example.invalid`,
          firstName: actor,
          lastName: 'WorkflowE2E',
        });
        assert.equal(
          created.statusCode,
          201,
          `Create ${actor}: ${JSON.stringify(created.body)}`,
        );
        users[actor] = {
          id: created.body.userId,
          token: jwks.signToken({ sub: created.body.userId }),
        };
        const response = await http(
          'PUT',
          `/users/${users[actor].id}/role`,
          'admin',
          { roleKey: actor === 'senior' ? 'senior-manager' : 'member' },
        );
        assert.equal(
          response.statusCode,
          200,
          `Assign role to ${actor}: ${JSON.stringify(response.body)}`,
        );
      }
      assert.equal(
        (await http('GET', '/me', actor)).statusCode,
        200,
        `Hydrate ${actor}`,
      );
    }
    withType = await createDefaultTypes((url, body) =>
      http('POST', url, 'admin', body),
    );
    return {
      users,
      http,
      holdCommand(pattern: string) {
        heldPatterns.add(pattern);
      },
      releasePattern(pattern: string) {
        heldPatterns.delete(pattern);
      },
      async heldCommand(
        pattern: string,
        predicate?: (command: any) => boolean,
      ) {
        return until(async () => {
          const index = heldCommands.findIndex(
            (command) =>
              command.pattern === pattern && (!predicate || predicate(command)),
          );
          return index < 0 ? false : heldCommands.splice(index, 1)[0];
        }, `held ${pattern} command`);
      },
      async forwardCommand(command: any) {
        channel!.sendToQueue(
          command.target,
          Buffer.from(JSON.stringify({ pattern: command.pattern, data: command })),
          {
            persistent: true,
            contentType: 'application/json',
            headers: {
              'x-rmq-command': 1,
              'x-command-version': command.version,
            },
          },
        );
        await channel!.waitForConfirms();
      },
      async participantResult(causationId: string) {
        return until(async () => {
          const index = receivedResults.findIndex(
            (envelope) => envelope.causationId === causationId,
          );
          return index < 0 ? false : receivedResults.splice(index, 1)[0];
        }, `participant result for ${causationId}`);
      },
      async publishCommandResult(command: any, data: Record<string, unknown>) {
        const [type, action] = `${command.pattern}_result`.split('.');
        const event = {
          id: randomUUID(),
          type,
          action,
          version: 1,
          source: command.target,
          occurredAt: new Date().toISOString(),
          correlationId: command.correlationId,
          causationId: command.causationId,
          actor: { type: 'system', id: command.target },
          data,
        };
        const pattern = `${type}.${action}`;
        channel!.publish(
          'pm.events',
          pattern,
          Buffer.from(JSON.stringify({ pattern, data: event })),
          {
            persistent: true,
            headers: { 'x-rmq-event': 1, 'x-event-version': 1 },
          },
        );
        await channel!.waitForConfirms();
        return event;
      },
      async dropQueuedResult(eventId: string) {
        await until(async () => {
          const others: amqp.GetMessage[] = [];
          let found = false;
          while (true) {
            const message = await channel!.get('w-manage-workflow', {
              noAck: true,
            });
            if (!message) break;
            if (JSON.parse(message.content.toString()).data?.id === eventId)
              found = true;
            else others.push(message);
          }
          for (const message of others)
            channel!.sendToQueue(
              'w-manage-workflow',
              message.content,
              message.properties,
            );
          await channel!.waitForConfirms();
          return found;
        }, `Drop result ${eventId}`);
      },
      async publishResult(event: any) {
        const pattern = `${event.type}.${event.action}`;
        channel!.publish(
          'pm.events',
          pattern,
          Buffer.from(JSON.stringify({ pattern, data: event })),
          {
            persistent: true,
            headers: { 'x-rmq-event': 1, 'x-event-version': 1 },
          },
        );
        await channel!.waitForConfirms();
      },
      async sweep() {
        const id = randomUUID();
        const command = {
          id,
          pattern: 'workflow.sweep',
          version: 1,
          source: 'w-job-scheduler',
          target: 'w-manage-workflow',
          occurredAt: new Date().toISOString(),
          correlationId: id,
          actor: { type: 'system', id: 'w-job-scheduler' },
          data: {},
        };
        channel!.sendToQueue(
          'w-manage-workflow',
          Buffer.from(JSON.stringify({ pattern: command.pattern, data: command })),
          {
            persistent: true,
            headers: { 'x-rmq-command': 1, 'x-command-version': 1 },
          },
        );
        await channel!.waitForConfirms();
      },
      async workflow(pattern: string, input: Record<string, unknown>) {
        try {
          const body = await workflowRpc!.send('w-manage-workflow', pattern, {
            ...input,
            requestId: randomUUID(),
            user: {
              sub: users.admin.id,
              iss: jwks!.issuer,
              permissions: ['workflows:manage'],
            },
          });
          return { statusCode: 200, body: body as any };
        } catch (error) {
          if (
            typeof (error as { statusCode?: unknown }).statusCode !== 'number'
          )
            throw error;
          return {
            statusCode: (error as { statusCode: number }).statusCode,
            body: error,
          };
        }
      },
      stop,
      start,
      close,
      diagnostics,
      db: mongo.db!,
      async directoryUser(actor: Actor) {
        const tokenResponse = await fetch(
          `${directory!.url}/realms/${realm}/protocol/openid-connect/token`,
          {
            method: 'POST',
            body: new URLSearchParams({ grant_type: 'client_credentials' }),
          },
        );
        const token = (await tokenResponse.json()) as { access_token: string };
        return (
          await fetch(
            `${directory!.url}/admin/realms/${realm}/users/${users[actor].id}`,
            { headers: { authorization: `Bearer ${token.access_token}` } },
          )
        ).json() as Promise<{ enabled: boolean }>;
      },
    };
  } catch (error) {
    const detail = diagnostics();
    await close();
    throw new Error(
      `Workflow E2E setup failed: ${error instanceof Error ? error.message : error}\n${detail}`,
      { cause: error },
    );
  }
}
export type WorkflowStack = Awaited<ReturnType<typeof startWorkflowStack>>;
