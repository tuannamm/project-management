const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { acquireTestInfra } = require('@lib-infrastructure/jest-preset/test-infra');

(async () => {
  const infra = await acquireTestInfra({
    project: 'identity-e2e', suite: 'real-auth',
    services: ['mongo', 'rabbitmq', 'keycloak'],
  });
  try {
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
        IDENTITY_TEST_KEYCLOAK_URL: infra.keycloak.url,
        IDENTITY_TEST_ADMIN: infra.keycloak.adminUser,
        IDENTITY_TEST_ADMIN_PASSWORD: infra.keycloak.adminPassword,
      },
    });
    const [exitCode] = await once(child, 'exit');
    process.exitCode = exitCode ?? 1;
  } finally { await infra.cleanup(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
