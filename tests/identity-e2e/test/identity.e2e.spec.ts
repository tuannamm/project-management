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
const { SMTPServer } = require('smtp-server');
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
test('gateway, identity service and real dependencies', async () => {
  const { createRegistryApp } = await import('../../../apps/service-discovery/dist/create-app.js');
  const realm = process.env.IDENTITY_TEST_REALM ?? `identity-test-${randomUUID()}`;
  const database = process.env.IDENTITY_TEST_DATABASE ?? realm.replaceAll('-', '_');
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
    smtp;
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
    await request('GET', '/me', undefined, undefined, 401);
    await request('GET', '/me', 'invalid', undefined, 401);
    const account = await request(
      'POST',
      '/users',
      adminToken,
      {
        username: 'alice',
        email: 'alice@example.invalid',
        firstName: 'Alice',
        lastName: 'Test',
      },
      201,
    );
    const id = account.userId;
    await request(
      'POST',
      '/users',
      adminToken,
      { username: 'alice', email: 'alice@example.invalid' },
      409,
    );
    await prepareLogin(id);
    const userToken = await signIn('alice', 'Test-Only-Password!42');
    const me = await request('GET', '/me', userToken);
    const rabbit = service.get(RabbitMQService);
    const claims = JSON.parse(
      Buffer.from(userToken.split('.')[1], 'base64url').toString(),
    );
    const rmqMe = await rabbit.send(realm, 'identity.me.get', {
      user: { sub: claims.sub, iss: claims.iss },
      requestId: randomUUID(),
    });
    assert.equal(
      rmqMe.userId,
      id,
      'Existing identity handler also responds over RMQ',
    );
    await assert.rejects(
      rabbit.send(realm, 'identity.me.get', {
        requestId: randomUUID(),
      }),
      (error) => error.code === 'UNAUTHENTICATED',
    );
    await assert.rejects(
      rabbit.send(realm, 'identity.me.get', {
        user: { sub: claims.sub, iss: claims.iss },
        requestId: randomUUID(),
        unexpected: true,
      }),
      (error) => error.code === 'VALIDATION_ERROR',
    );
    assert.equal(me.userId, id);
    assert.equal(me.profile.userId, id, 'User creation persists a local record');
    assert.deepEqual(
      rmqMe.profile,
      me.profile,
      'Queries leave the record unchanged',
    );
    assert.equal('username' in me.profile, false);
    assert.equal('displayName' in me.profile, false);
    await request('PATCH', '/me', userToken, {
      locale: 'vi',
      timezone: 'Asia/Ho_Chi_Minh',
    });
    // Self rename against real Keycloak: a one-field update keeps the others.
    await request('PATCH', '/me', userToken, { firstName: '  Alicia ' });
    const renamed = await request('GET', '/me', userToken);
    assert.deepEqual(
      [renamed.firstName, renamed.lastName, renamed.email],
      ['Alicia', 'Test', 'alice@example.invalid'],
    );
    assert.equal(renamed.emailVerified, true);
    await request('PATCH', '/me', userToken, { lastName: 'Nguyễn' });
    const listed = await request(
      'GET',
      `/directory/users?ids=${id}`,
      adminToken,
    );
    assert.equal(listed.items[0].displayName, 'Alicia Nguyễn');
    await request('PATCH', '/me', userToken, { firstName: 'A\u0000' }, 400);
    await request(
      'PATCH',
      '/me',
      userToken,
      { userId: 'victim', locale: 'vi' },
      400,
    );
    assert.equal((await request('GET', '/me', userToken)).profile.locale, 'vi');
    await request('GET', '/users', userToken, undefined, 403);
    const roles = await request('GET', '/roles', adminToken);
    assert.deepEqual(roles.items.map((role) => role.key).sort(), [
      'admin',
      'member',
      'senior-manager',
    ]);
    const lastAdmin = await request(
      'PUT',
      `/users/${adminId}/role`,
      adminToken,
      { roleKey: 'member' },
      409,
    );
    assert.equal(lastAdmin.code, 'LAST_ADMIN_PROTECTED');
    const assignment = await request('PUT', `/users/${id}/role`, adminToken, {
      roleKey: 'senior-manager',
    });
    assert.equal(assignment.userId, id);
    assert.equal(assignment.role.key, 'senior-manager');
    // Allow the gateway's test TTL to expire after the earlier denied request.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const seniorPage = await request('GET', '/users?search=alice', userToken);
    assert.equal(seniorPage.items.length, 1);
    const page = await request(
      'GET',
      '/users?search=alice&limit=1',
      adminToken,
    );
    assert.equal(page.items.length, 1);
    await request('GET', '/users?limit=101', adminToken, undefined, 400);
    await request(
      'PATCH',
      `/users/${id}`,
      adminToken,
      { email: 'alice-new@example.invalid' },
      204,
    );
    assert.equal(
      (await request('GET', `/users/${id}`, adminToken)).emailVerified,
      false,
    );
    await request(
      'PATCH',
      `/users/${id}`,
      adminToken,
      { username: 'other' },
      400,
    );
    await request('GET', '/users/missing', adminToken, undefined, 404);
    // No SMTP is configured in this disposable realm. No real email is sent.
    await request(
      'POST',
      `/users/${id}/password-reset-email`,
      adminToken,
      undefined,
      503,
    );
    const messages = [];
    smtp = new SMTPServer({
      disabledCommands: ['AUTH', 'STARTTLS'],
      onData(stream, session, callback) {
        let raw = '';
        stream.on('data', (chunk) => {
          raw += chunk.toString();
        });
        stream.on('end', () => {
          messages.push({
            raw,
            recipients: session.envelope.rcptTo.map((r) => r.address),
          });
          callback();
        });
        stream.on('error', callback);
      },
    });
    const smtpPort = await freePort();
    await new Promise((resolve, reject) => {
      smtp.on('error', reject);
      smtp.listen(smtpPort, '0.0.0.0', resolve);
    });
    await master(`realms/${realm}`, 'PUT', {
      smtpServer: {
        host: process.env.IDENTITY_TEST_SMTP_HOST ?? 'host.docker.internal',
        port: String(smtpPort),
        from: 'identity-tests@example.invalid',
        ssl: 'false',
        starttls: 'false',
        auth: 'false',
      },
    });
    await request(
      'POST',
      `/users/${id}/password-reset-email`,
      adminToken,
      undefined,
      204,
    );
    assert.equal(
      messages.length,
      1,
      'Local SMTP received one password action email',
    );
    assert.deepEqual(messages[0].recipients, ['alice-new@example.invalid']);
    assert.ok(
      messages[0].raw.includes('action-token'),
      'Email contains a Keycloak action link',
    );
    await request(
      'PATCH',
      `/users/${id}/status`,
      adminToken,
      { enabled: false },
      204,
    );
    await request('GET', '/me', userToken, undefined, 403);
    assert.equal(
      (await request('GET', `/users/${id}`, adminToken)).enabled,
      false,
    );
    const sessions = await (
      await master(`realms/${realm}/users/${id}/sessions`)
    ).json();
    assert.ok(Array.isArray(sessions));
    assert.equal(sessions.length, 0);
    await request(
      'PATCH',
      `/users/${id}/status`,
      adminToken,
      { enabled: true },
      204,
    );
    const health = await fetch(`http://127.0.0.1:${healthPort}/health/ready`);
    assert.equal(health.status, 200);
    const connection = service.get(getConnectionToken());
    await connection.close();
    await request('GET', '/me', userToken, undefined, 503);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(
      (await fetch(`http://127.0.0.1:${healthPort}/health/ready`)).status,
      503,
    );
    console.log(
      'PASS E2E: verified JWT → HTTP gateway → real registry → TCP → Keycloak/MongoDB; admin/user permissions, CRUD, profile, SMTP failure/success captured locally, disable/session and storage failure',
    );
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
    if (smtp)
      await cleanup(() => new Promise((resolve) => smtp.close(resolve)));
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
