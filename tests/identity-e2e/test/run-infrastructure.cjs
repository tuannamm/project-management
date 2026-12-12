const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { acquireTestInfra } = require('@lib-infrastructure/jest-preset/test-infra');

(async () => {
  const infra = await acquireTestInfra({
    project: 'identity-e2e', suite: 'real-auth',
    services: ['mongo', 'rabbitmq', 'keycloak'],
  });
  let redisContainer;
  try {
    // Authorization uses global Redis keys, so a private container avoids shared-test collisions.
    redisContainer = execFileSync('docker', ['run', '-d', '--rm', '-p', '127.0.0.1::6379', 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no'], { encoding: 'utf8' }).trim();
    const redisPort = execFileSync('docker', ['port', redisContainer, '6379/tcp'], { encoding: 'utf8' }).trim().split(':').pop();
    const child = spawn(process.execPath, [
      require.resolve('@lib-infrastructure/jest-preset/run-jest'),
      '--config', 'jest.e2e.config.cjs', '--maxWorkers=2',
    ], {
      stdio: 'inherit',
      env: {
        ...process.env,
        SERVICE_NAME: process.env.SERVICE_NAME?.trim() || 'w-identity',
        IDENTITY_TEST_REALM: infra.keycloak.realmName('auth'),
        IDENTITY_TEST_DATABASE: infra.mongo.dbName,
        IDENTITY_TEST_MONGO_URI: infra.mongo.uri,
        IDENTITY_TEST_RABBITMQ_URI: infra.rabbitmq.uri,
        IDENTITY_TEST_REDIS_URI: `redis://127.0.0.1:${redisPort}`,
        IDENTITY_TEST_KEYCLOAK_URL: infra.keycloak.url,
        IDENTITY_TEST_ADMIN: infra.keycloak.adminUser,
        IDENTITY_TEST_ADMIN_PASSWORD: infra.keycloak.adminPassword,
      },
    });
    const [exitCode] = await once(child, 'exit');
    process.exitCode = exitCode ?? 1;
  } finally {
    try { if (redisContainer) execFileSync('docker', ['stop', redisContainer], { stdio: 'ignore' }); }
    finally { await infra.cleanup(); }
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
