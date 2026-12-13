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
test('admin password reset through the real identity stack', async () => {
  const { createRegistryApp } = await import('../../../apps/service-discovery/dist/create-app.js');
  const realm = `password-reset-${randomUUID()}`;
  const database = `password_reset_${randomUUID().replaceAll('-', '')}`;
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
    testError;
  let authorizationOutput = '';
  const cleanupErrors = [];
  let capturedOutput = '';
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk, ...args) => { capturedOutput += String(chunk); return stdoutWrite(chunk, ...args); }) as typeof process.stdout.write;
  process.stderr.write = ((chunk, ...args) => { capturedOutput += String(chunk); return stderrWrite(chunk, ...args); }) as typeof process.stderr.write;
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
      authz: { cacheTtlMs: 1, cacheMaxEntries: 100 },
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
    http = await createGatewayApp(gateway);
    await http.init();
    const adminToken = await signIn('test-admin', 'Test-Only-Password!42');
    const inject = (method, url, token, payload) => http.inject({
      method, url, headers: { authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { payload }),
    });
    const validPassword = (password) => {
      assert.match(password, /^[A-HJ-NP-Za-km-np-z2-9]{12}$/);
      assert.match(password, /[A-Z]/);
      assert.match(password, /[a-z]/);
      assert.match(password, /[2-9]/);
    };
    const created = await inject('POST', '/users', adminToken, {
      username: 'alice', email: 'alice@example.invalid', firstName: 'Alice', lastName: 'Test',
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.headers['cache-control'], 'no-store');
    const account = created.json();
    validPassword(account.temporaryPassword);
    const id = account.userId;
    const grant = (params) => fetch(`${keycloak}/realms/${realm}/protocol/openid-connect/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: 'pm-web', ...params }),
    });
    const temporaryGrant = await grant({ grant_type: 'password', username: 'alice', password: account.temporaryPassword });
    assert.equal(temporaryGrant.status, 400);
    assert.match(JSON.stringify(await temporaryGrant.json()), /Account is not fully set up/i);
    await prepareLogin(id);
    const oldSession = await (await grant({ grant_type: 'password', username: 'alice', password: 'Test-Only-Password!42' })).json();
    assert.ok(oldSession.refresh_token);
    const operator = await request('POST', '/users', adminToken, {
      username: 'operator', email: 'operator@example.invalid', firstName: 'Operator', lastName: 'Test',
    }, 201);
    await prepareLogin(operator.userId);
    const operatorToken = await signIn('operator', 'Test-Only-Password!42');
    await request('POST', '/roles', adminToken, { key: 'operator', name: 'Operator', permissionKeys: ['users:write'] }, 201);
    await request('PUT', `/users/${operator.userId}/role`, adminToken, { roleKey: 'operator' });
    await new Promise(resolve => setTimeout(resolve, 200));
    const operatorCreated = await inject('POST', '/users', operatorToken, {
      username: 'operator-created', email: 'operator-created@example.invalid', firstName: 'Operator', lastName: 'Created',
    });
    assert.equal(operatorCreated.statusCode, 201, 'Operator has users:write');
    const denied = await inject('POST', `/users/${id}/password-reset`, operatorToken);
    assert.equal(denied.statusCode, 403);
    const obsolete = await inject('POST', `/users/${id}/password-reset-email`, adminToken);
    assert.equal(obsolete.statusCode, 404);
    const reset = await inject('POST', `/users/${id}/password-reset`, adminToken);
    assert.equal(reset.statusCode, 200);
    assert.equal(reset.headers['cache-control'], 'no-store');
    const result = reset.json();
    assert.deepEqual(Object.keys(result).sort(), ['sessionsRevoked', 'temporaryPassword', 'userId']);
    assert.equal(result.userId, id);
    assert.equal(result.sessionsRevoked, true);
    validPassword(result.temporaryPassword);
    const refresh = await grant({ grant_type: 'refresh_token', refresh_token: oldSession.refresh_token });
    assert.equal(refresh.status, 400);
    const resetGrant = await grant({ grant_type: 'password', username: 'alice', password: result.temporaryPassword });
    assert.equal(resetGrant.status, 400);
    assert.match(JSON.stringify(await resetGrant.json()), /Account is not fully set up/i);
    const { OUTBOX_COLLECTION } = require('@lib-infrastructure/events');
    const connection = service.get(getConnectionToken());
    const row = await connection.collection(OUTBOX_COLLECTION).findOne({ routingKey: 'user.password_reset' });
    assert.ok(row);
    assert.equal(row.envelope.actor.id, adminId);
    assert.equal(row.envelope.activity.target.id, id);
    assert.deepEqual(row.envelope.data, { userId: id });
    for (const secret of [account.temporaryPassword, operator.temporaryPassword, operatorCreated.json().temporaryPassword, result.temporaryPassword]) {
      assert.ok(!JSON.stringify(row).includes(secret), 'Activity event must not include the password');
      assert.ok(!(capturedOutput + authorizationOutput).includes(secret), 'Service and gateway logs must not include the password');
    }
  } catch (error) {
    testError = error;
  } finally {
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
    if (process.env.RABBITMQ_QUEUE === realm)
      await cleanup(async () => {
        const broker = await amqp.connect(process.env.RABBITMQ_URI);
        try {
          const channel = await broker.createChannel();
          try {
            await channel.deleteQueue(realm);
            await channel.deleteQueue(`${realm}.dlq`);
            await channel.deleteExchange(`${realm}.dlx`);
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
  process.stdout.write = stdoutWrite;
  process.stderr.write = stderrWrite;
  if (testError) throw testError;
  assert.equal(cleanupErrors.length, 0, 'Disposable resources were cleaned');
}, 180_000);
