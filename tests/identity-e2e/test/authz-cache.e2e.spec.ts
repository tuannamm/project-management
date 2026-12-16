import { createAllTestIndexes } from '../../index-fixtures';
import { test } from '@jest/globals';
// Uses a disposable realm/database; does not modify the dev pm realm.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { verifyMongoRepository } from '../../../apps/w-identity/test/mongo-repository.fixture';
const appDir = path.resolve(__dirname, '../../../apps/w-identity');
const gatewayDir = path.resolve(appDir, '../api-gateway');
const authorizationDir = path.resolve(appDir, '../w-authorization');
const gatewayRequire = createRequire(path.join(gatewayDir, 'package.json'));
const { NestFactory } = require('@nestjs/core');
const { Transport } = require('@nestjs/microservices');
const {
  startRabbitMQ,
  RabbitMQService,
} = require('@lib-infrastructure/rabbitmq');
const {
  resetDecoratedIntegrationEvents,
} = require('@lib-infrastructure/events');
const amqp = require('amqplib');
const { createConnection } = require('mongoose');
const { getConnectionToken } = require('@nestjs/mongoose');
const { buildGateway } = gatewayRequire('./dist/gateway/bootstrap.js');
const { createGatewayApp } = gatewayRequire('./dist/create-app.js');
test('gateway authorization cache invalidation and Redis fallback', async () => {
  const { createRegistryApp } = await import('../../../apps/service-discovery/dist/create-app.js');
  const realm = `authz-cache-${randomUUID()}`;
  const database = realm.replaceAll('-', '_');
  const keycloak =
    process.env.IDENTITY_TEST_KEYCLOAK_URL ?? 'http://localhost:8081';
  const mongo =
    process.env.IDENTITY_TEST_MONGO_URI ??
    'mongodb://admin:admin123@localhost:27017/?authSource=admin';
  let masterToken,
    registry,
    service,
    authorization,
    gateway,
    http,
    testError,
    fallbackGateway,
    fallbackHttp;
  let authorizationOutput = '';
  const cleanupErrors = [];
  async function cleanup(action) {
    try {
      await action();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  const freePort = async () => {
    const server = createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    return port;
  };
  async function master(url, method = 'GET', body) {
    const response = await fetch(`${keycloak}/admin/${url}`, {
      method,
      headers: {
        authorization: `Bearer ${masterToken}`,
        'content-type': 'application/json',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000),
    });
    assert.ok(
      response.ok,
      `Keycloak fixture ${method} ${url}: HTTP ${response.status}`,
    );
    return response;
  }
  async function signIn(username, password) {
    const response = await fetch(
      `${keycloak}/realms/${realm}/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: 'pm-web',
          grant_type: 'password',
          username,
          password,
        }),
        signal: AbortSignal.timeout(5000),
      },
    );
    assert.equal(response.status, 200, 'Test-only user token issuance');
    return (await response.json()).access_token;
  }
  async function prepareLogin(userId) {
    await master(`realms/${realm}/users/${userId}`, 'PUT', {
      requiredActions: [],
      emailVerified: true,
    });
    await master(`realms/${realm}/users/${userId}/reset-password`, 'PUT', {
      type: 'password',
      value: 'Test-Only-Password!42',
      temporary: false,
    });
  }
  async function request(method, url, token, payload, status = 200) {
    const response = await http.inject({
      method,
      url,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(payload !== undefined ? { payload } : {}),
    });
    assert.equal(
      response.statusCode,
      status,
      `${method} ${url}: ${response.body}`,
    );
    return status === 204 ? undefined : response.json();
  }
  try {
    await verifyMongoRepository();
    const response = await fetch(
      `${keycloak}/realms/master/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: 'admin-cli',
          grant_type: 'password',
          username: process.env.IDENTITY_TEST_ADMIN ?? 'admin',
          password: process.env.IDENTITY_TEST_ADMIN_PASSWORD ?? 'admin',
        }),
        signal: AbortSignal.timeout(10000),
      },
    );
    assert.equal(response.status, 200, 'Keycloak test fixture admin login');
    masterToken = (await response.json()).access_token;
    const fixture = JSON.parse(
      readFileSync(path.join(appDir, 'fixtures/pm-realm.json'), 'utf8'),
    );
    fixture.realm = realm;
    fixture.clients.find(
      (c) => c.clientId === 'pm-web',
    ).directAccessGrantsEnabled = true; // Disposable realm only.
    fixture.users.push({
      username: 'test-admin',
      enabled: true,
      email: 'test-admin@example.invalid',
      firstName: 'Test',
      lastName: 'Admin',
      emailVerified: true,
      credentials: [
        { type: 'password', value: 'Test-Only-Password!42', temporary: false },
      ],
    });
    await master('realms', 'POST', fixture);
    const admins = await (
      await master(`realms/${realm}/users?username=test-admin&exact=true`)
    ).json();
    assert.equal(admins.length, 1, 'Fixture admin exists');
    const adminId = admins[0].id;
    const registryPort = await freePort();
    const tcpPort = await freePort();
    const healthPort = await freePort();
    const authorizationPort = await freePort();
    const authorizationHealthPort = await freePort();
    registry = await createRegistryApp(
      { config: { port: registryPort, leaseTtlMs: 3000, bodyLimit: '64kb' } },
      false,
    );
    await registry.listen(registryPort, '127.0.0.1');
    Object.assign(process.env, {
      PORT: String(tcpPort),
      IDENTITY_HOST: '127.0.0.1',
      HEALTH_PORT: String(healthPort),
      HEALTH_HOST: '127.0.0.1',
      SERVICE_NAME: 'w-identity',
      RABBITMQ_URI:
        process.env.IDENTITY_TEST_RABBITMQ_URI ??
        'amqp://guest:guest@localhost:5672',
      RABBITMQ_QUEUE: realm,
      RABBITMQ_EXCHANGE: `${realm}.events`,
      RABBITMQ_DLX: `${realm}.dlx`,
      RABBITMQ_DLQ: `${realm}.dlq`,
      RABBITMQ_RETRY_DELAYS_MS: 'none',
      SERVICE_INSTANCE_ID: realm,
      SERVICE_ADVERTISE_HOST: '127.0.0.1',
      REGISTRY_URL: `http://127.0.0.1:${registryPort}`,
      MONGODB_URI: (() => {
        const uri = new URL(mongo);
        uri.pathname = '/' + database;
        return uri.toString();
      })(),
      KEYCLOAK_URL: keycloak,
      KEYCLOAK_REALM: realm,
      KEYCLOAK_ISSUER: `${keycloak}/realms/${realm}`,
      KEYCLOAK_CLIENT_ID: 'identity-service',
      KEYCLOAK_CLIENT_SECRET: 'dev-identity-secret',
      REDIS_URI: process.env.IDENTITY_TEST_REDIS_URI,
      AUTHZ_CACHE_TTL_SECONDS: '3600',
    });
    // One shared database for every service (same as production config): identity and
    // authorization must coexist without clashing collections or indexes.
    const authorizationMongo = new URL(mongo);
    authorizationMongo.pathname = '/' + database;
    // Services create no indexes (w-index-generator does); the stack creates the ones its scenarios rely on.
    await createAllTestIndexes(authorizationMongo.toString());
    // Real entrypoint (dist/main.js), so the e2e exercises the bootstrap that ships.
    authorization = spawn(
      process.execPath,
      [path.join(authorizationDir, 'dist/main.js')],
      {
        cwd: authorizationDir,
        env: {
          ...process.env,
          PORT: String(authorizationPort),
          HEALTH_PORT: String(authorizationHealthPort),
          AUTHORIZATION_HOST: '127.0.0.1',
          SERVICE_NAME: 'w-authorization',
          SERVICE_INSTANCE_ID: `${realm}-authorization`,
          RABBITMQ_QUEUE: `${realm}-authorization`,
          RABBITMQ_DLX: `${realm}-authorization.dlx`,
          RABBITMQ_DLQ: `${realm}-authorization.dlq`,
          MONGODB_URI: authorizationMongo.toString(),
          BOOTSTRAP_ADMIN_USER_ID: adminId,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    authorization.stdout.on('data', (chunk) => {
      authorizationOutput += chunk;
    });
    authorization.stderr.on('data', (chunk) => {
      authorizationOutput += chunk;
    });
    // verifyMongoRepository() imports the TS source event class while AppModule loads compiled dist/.
    resetDecoratedIntegrationEvents();
    const { AppModule } = require(path.join(appDir, 'dist/app.module.js'));
    service = await NestFactory.create(AppModule, {
      logger: false,
      abortOnError: false,
    });
    service.connectMicroservice({
      transport: Transport.TCP,
      options: { host: '127.0.0.1', port: tcpPort },
    });
    await service.init();
    await startRabbitMQ(service);
    await service.startAllMicroservices();
    gateway = await buildGateway({
      project: 'identity',
      auth: { issuer: `${keycloak}/realms/${realm}`, audience: 'w-identity' },
      authz: { cacheTtlMs: 3_600_000, cacheMaxEntries: 100 },
      specPath: path.join(gatewayDir, 'specs/identity/openapi.yml'),
      specsDir: path.join(gatewayDir, 'specs'),
      discovery: {
        url: `http://127.0.0.1:${registryPort}`,
        pollIntervalMs: 100,
      },
      rpcTimeoutMs: 10000,
      bodyLimit: 1048576,
      failoverMaxAttempts: 1,
      port: 0,
    });
    for (
      let i = 0;
      i < 100 &&
      (!(await gateway.discovery.resolve('identity.me.get')).length ||
        !(await gateway.discovery.resolve('authorization.access.resolve'))
          .length);
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(
      (await gateway.discovery.resolve('identity.me.get')).length,
      1,
      'Real service discovery registration',
    );
    assert.equal(
      (await gateway.discovery.resolve('authorization.access.resolve')).length,
      1,
      `Authorization registration: ${authorizationOutput}`,
    );
    process.env.RABBITMQ_QUEUE = `${realm}-gateway`;
    process.env.RABBITMQ_DLX = `${realm}-gateway.dlx`;
    process.env.RABBITMQ_DLQ = `${realm}-gateway.dlq`;
    const { AuthorizationEventsController } = gatewayRequire('./dist/authorization-events.controller.js');
    const processedEvents = new Set<string>();
    const originalHandlers = new Map<string, Function>();
    for (const name of ['globalChanged', 'userChanged']) {
      const original = AuthorizationEventsController.prototype[name];
      originalHandlers.set(name, original);
      const wrapped = async function (event) {
        await original.call(this, event);
        processedEvents.add(event.id);
      };
      for (const key of Reflect.getMetadataKeys(original))
        Reflect.defineMetadata(key, Reflect.getMetadata(key, original), wrapped);
      AuthorizationEventsController.prototype[name] = wrapped;
    }
    try {
      http = await createGatewayApp(gateway);
    } finally {
      for (const [name, handler] of originalHandlers)
        AuthorizationEventsController.prototype[name] = handler;
    }
    await http.init();
    const originalSend = gateway.transport.send.bind(gateway.transport);
    let resolves = 0;
    gateway.transport.send = (...args) => {
      if (args[1] === 'authorization.access.resolve') resolves++;
      return originalSend(...args);
    };
    async function waitForEvent(routingKey, data, description) {
      const outbox = service.get(getConnectionToken()).db.collection('event_outbox');
      const deadline = Date.now() + 10000;
      let event;
      while (Date.now() < deadline) {
        event = await outbox.findOne({ routingKey, ...data });
        if (event && processedEvents.has(event.envelope.id)) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.fail(`Timed out waiting for ${description}: ${event?.envelope?.id ?? 'event not published'}`);
    }
    const adminToken = await signIn('test-admin', 'Test-Only-Password!42');
    async function createUser(username) {
      const account = await request('POST', '/users', adminToken, {
        username, email: `${username}@example.invalid`, firstName: username, lastName: 'Test',
      }, 201);
      await prepareLogin(account.userId);
      return { id: account.userId, token: await signIn(username, 'Test-Only-Password!42') };
    }
    async function eventuallyStatus(token, expected) {
      let last;
      const deadline = Date.now() + 10000;
      do {
        last = await http.inject({ method: 'GET', url: '/users', headers: { authorization: `Bearer ${token}` } });
        if (last.statusCode === expected) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      assert.equal(last.statusCode, expected, `Permission change did not propagate: ${last.body}`);
    }
    await request('POST', '/roles', adminToken, {
      key: 'cache-test', name: 'Cache test', permissionKeys: ['users:read'],
    }, 201);
    await waitForEvent('authorization.roles_changed', { 'envelope.data.roleKey': 'cache-test', 'envelope.data.change': 'created' }, 'role creation invalidation');
    const alice = await createUser('cache-alice');
    const bob = await createUser('cache-bob');
    for (const user of [alice, bob]) {
      await request('PUT', `/users/${user.id}/role`, adminToken, { roleKey: 'cache-test' });
      await eventuallyStatus(user.token, 200);
    }
    // After the assignment events settle, use a fresh user to count cold and warm lookups.
    const carol = await createUser('cache-carol');
    await waitForEvent('user.created', { 'envelope.data.userId': carol.id }, 'Carol user creation invalidation');
    await request('PUT', `/users/${carol.id}/role`, adminToken, { roleKey: 'cache-test' });
    await waitForEvent('authorization.user_roles_changed', { 'envelope.data.userId': carol.id }, 'Carol role assignment invalidation');
    const cold = resolves;
    await request('GET', '/users', carol.token);
    assert.equal(resolves - cold, 1, 'The first request must resolve authorization over RPC');
    const before = resolves;
    await request('GET', '/users', carol.token);
    await request('GET', '/users', carol.token);
    assert.equal(resolves - before, 0, 'Two repeated requests must use the cached authorization decision');
    console.log('PASS cache hit: 2 repeated requests, 0 authorization RPC calls');

    await request('PUT', `/users/${alice.id}/role`, adminToken, { roleKey: 'member' });
    await eventuallyStatus(alice.token, 403);
    console.log('PASS user role change: 1 previously authorized user denied within 10 seconds');

    await request('POST', '/roles/cache-test/permissions/remove', adminToken, { permissionKeys: ['users:read'] });
    await Promise.all([eventuallyStatus(bob.token, 403), eventuallyStatus(carol.token, 403)]);
    await request('POST', '/roles/cache-test/permissions', adminToken, { permissionKeys: ['users:read'] });
    await Promise.all([eventuallyStatus(bob.token, 200), eventuallyStatus(carol.token, 200)]);
    console.log('PASS role permissions: 2 users denied after revocation and allowed after restoration');

    await request('PATCH', `/users/${bob.id}/status`, adminToken, { enabled: false }, 204);
    await eventuallyStatus(bob.token, 403);
    console.log('PASS user status: disabled cached user denied within 10 seconds');

    // A separate gateway points at an unused port, leaving the shared Redis untouched.
    const previousRedis = process.env.REDIS_URI;
    process.env.REDIS_URI = `redis://127.0.0.1:${await freePort()}`;
    try {
      process.env.RABBITMQ_QUEUE = `${realm}-fallback`;
      process.env.RABBITMQ_DLX = `${realm}-fallback.dlx`;
      process.env.RABBITMQ_DLQ = `${realm}-fallback.dlq`;
      fallbackGateway = await buildGateway(gateway.config);
      fallbackHttp = await createGatewayApp(fallbackGateway);
      await fallbackHttp.init();
    } finally {
      process.env.REDIS_URI = previousRedis;
    }
    const fallbackSend = fallbackGateway.transport.send.bind(fallbackGateway.transport);
    let fallbackResolves = 0;
    fallbackGateway.transport.send = (...args) => {
      if (args[1] === 'authorization.access.resolve') fallbackResolves++;
      return fallbackSend(...args);
    };
    for (const [token, expected] of [[carol.token, 200], [alice.token, 403]]) {
      const response = await fallbackHttp.inject({
        method: 'GET', url: '/users', headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(response.statusCode, expected, `Redis unavailable: ${response.body}`);
    }
    assert.equal(fallbackResolves, 2, 'Both decisions must be resolved over RPC when Redis is unavailable');
    console.log('PASS Redis unavailable: 1 allowed and 1 denied decision, 2 authorization RPC calls');

  } catch (error) {
    testError = error;
  } finally {
    if (fallbackHttp) await cleanup(() => fallbackHttp.close());
    if (fallbackGateway) {
      fallbackGateway.discovery.close();
      await cleanup(() => fallbackGateway.transport.close());
    }
    if (http) await cleanup(() => http.close());
    if (gateway) {
      gateway.discovery.close();
      await cleanup(() => gateway.transport.close());
    }
    if (service) await cleanup(() => service.close());
    if (
      authorization &&
      authorization.exitCode === null &&
      authorization.signalCode === null
    )
      await cleanup(async () => {
        const exited = once(authorization, 'exit');
        authorization.kill('SIGTERM');
        await exited;
      });
    if (process.env.RABBITMQ_URI)
      await cleanup(async () => {
        const broker = await amqp.connect(process.env.RABBITMQ_URI);
        try {
          const channel = await broker.createChannel();
          try {
            for (const name of [realm, `${realm}-gateway`, `${realm}-fallback`]) {
              await channel.deleteQueue(name);
              await channel.deleteQueue(`${name}.dlq`);
              await channel.deleteExchange(`${name}.dlx`);
            }
            await channel.deleteExchange(`${realm}.events`);
          } finally {
            await channel.close();
          }
        } finally {
          await broker.close();
        }
      });
    if (registry) await cleanup(() => registry.close());
    if (masterToken)
      await cleanup(async () => {
        const result = await fetch(`${keycloak}/admin/realms/${realm}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${masterToken}` },
        });
        assert.ok([204, 404].includes(result.status), 'Clean disposable realm');
      });
    await cleanup(async () => {
      const connection = await createConnection(mongo, {
        dbName: database,
        serverSelectionTimeoutMS: 2000,
      }).asPromise();
      try {
        await connection.dropDatabase();
      } finally {
        await connection.close();
      }
    });
  }
  if (testError) throw testError;
  assert.equal(cleanupErrors.length, 0, 'Disposable resources were cleaned');
}, 180_000);
