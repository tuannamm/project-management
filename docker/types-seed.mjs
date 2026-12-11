// Local compose only: default project/task types, created through the resource RPCs as the bootstrap admin.
// A catalog that already has any type (even inactive) is left alone.
import { ClientProxyFactory, Transport } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';

const type = (code, name, color, icon) => ({ code, name, color, icon });
const defaults = {
  projectTypes: [type('INTERNAL', 'Nội bộ', 'brand', 'folder'), type('CLIENT', 'Khách hàng', 'violet', 'users')],
  taskTypes: [
    type('FEATURE', 'Tính năng', 'ok', 'check-square'),
    type('BUG', 'Lỗi', 'err', 'alert'),
    type('GENERAL', 'Công việc chung', 'neutral', 'clipboard'),
  ],
};

const { BOOTSTRAP_ADMIN_USER_ID: sub, KEYCLOAK_ISSUER: iss } = process.env;
if (!sub || !iss) throw new Error('BOOTSTRAP_ADMIN_USER_ID and KEYCLOAK_ISSUER are required');

const client = ClientProxyFactory.create({
  transport: Transport.TCP,
  options: { host: 'w-resource-management', port: 4004 },
});
const user = { sub, iss, permissions: ['types:manage'] };
const send = (pattern, input = {}) =>
  firstValueFrom(client.send(pattern, { ...input, user, requestId: 'types-seed' }).pipe(timeout(10_000)));

// Retried here, not by restarting: after a half-done run the catalog is no longer empty.
// shortcut: a container killed mid-seed leaves the rest to be added in the UI.
async function retry(call, attempts = 10) {
  try {
    return await call();
  } catch (error) {
    if (error?.code === 'TYPE_CODE_TAKEN') return;
    if (attempts <= 1) throw error;
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return retry(call, attempts - 1);
  }
}

try {
  for (const [kind, types] of Object.entries(defaults)) {
    const { items } = await retry(() => send(`resource.${kind}.list`));
    if (items.length) {
      console.log(`${kind}: ${items.length} already there, nothing seeded`);
      continue;
    }
    for (const input of types) await retry(() => send(`resource.${kind}.create`, input));
    console.log(`${kind}: seeded ${types.map((t) => t.code).join(', ')}`);
  }
} catch (error) {
  console.error('types seed failed:', error?.code ?? error?.message ?? error);
  process.exitCode = 1;
} finally {
  client.close();
}
