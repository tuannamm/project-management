import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const require = createRequire(import.meta.url);
const { MongoClient } = require(path.join(REPO_ROOT, 'node_modules/mongodb'));

const DOCKER_ENV = {
  ...process.env,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG || '/tmp/dcfg',
  DOCKER_HOST: process.env.DOCKER_HOST || 'unix:///Users/nguyentrantuannam/.docker/run/docker.sock',
};

const TARGET_URL = process.env.TARGET_URL || 'http://127.0.0.1:38000';
const K6_TARGET_URL = process.env.K6_TARGET_URL || 'http://api-gateway:38000';
const KEYCLOAK_URL = process.env.KEYCLOAK_URL || 'http://127.0.0.1:38081';
const MONGODB_URI =
  process.env.MONGODB_URI ||
  'mongodb://admin:admin123@127.0.0.1:38017/project-management?authSource=admin&replicaSet=rs0&directConnection=true';
const RABBITMQ_API = process.env.RABBITMQ_API || 'http://127.0.0.1:38672/api';
const RABBITMQ_AUTH = `Basic ${Buffer.from(process.env.RABBITMQ_AUTH || 'guest:guest').toString('base64')}`;
const RESULTS_DIR = process.env.RESULTS_DIR || '/tmp/g2-4-results';
const DEFAULT_PASSWORD = process.env.LOAD_USER_PASSWORD || 'LoadTest-2026!';
const ADMIN_PASSWORD = process.env.LOAD_ADMIN_PASSWORD || '123';
const K6_NETWORK = 'pm-load_pm-load-network';
const ACTUAL_K6_NETWORK = 'pm-load-network';

function assertSafeTarget(label, raw, allowInternal = false) {
  const forbidden = new Set(['3000', '8081', '27017']);
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`REFUSED: invalid ${label}: ${raw}`);
  }
  if (!u.port) throw new Error(`REFUSED: ${label} missing explicit port: ${raw}`);
  if (forbidden.has(u.port)) throw new Error(`REFUSED: ${label} uses forbidden port ${u.port}: ${raw}`);
  const allowedHosts = new Set(['127.0.0.1', 'localhost']);
  if (allowInternal) {
    allowedHosts.add('api-gateway');
    allowedHosts.add('host.docker.internal');
  }
  if (!allowedHosts.has(u.hostname)) {
    throw new Error(`REFUSED: ${label} targets unexpected host ${u.hostname}: ${raw}`);
  }
}

function verifyAllTargets() {
  console.log(`[guard] TARGET_URL=${TARGET_URL}`);
  console.log(`[guard] K6_TARGET_URL=${K6_TARGET_URL}`);
  console.log(`[guard] KEYCLOAK_URL=${KEYCLOAK_URL}`);
  console.log(`[guard] MONGODB_URI=${MONGODB_URI}`);
  console.log(`[guard] RABBITMQ_API=${RABBITMQ_API}`);
  assertSafeTarget('TARGET_URL', TARGET_URL, false);
  assertSafeTarget('K6_TARGET_URL', K6_TARGET_URL, true);
  assertSafeTarget('KEYCLOAK_URL', KEYCLOAK_URL, false);
  assertSafeTarget('MONGODB_URI', MONGODB_URI, false);
  assertSafeTarget('RABBITMQ_API', RABBITMQ_API, false);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function median(vals) {
  if (!vals.length) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function stats(vals) {
  if (!vals.length) return { median: 0, min: 0, max: 0, values: [] };
  const s = [...vals].sort((a, b) => a - b);
  return { median: median(s), min: s[0], max: s[s.length - 1], values: vals };
}

async function api(method, urlPath, token, body, expectedStatus) {
  const res = await fetch(`${TARGET_URL}${urlPath}`, {
    method,
    headers: {
      Connection: 'close',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  if (expectedStatus !== undefined) {
    const allowed = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
    if (!allowed.includes(res.status)) {
      throw new Error(`${method} ${urlPath} -> ${res.status} (expected ${allowed}): ${text.slice(0, 400)}`);
    }
  } else if (!res.ok) {
    throw new Error(`${method} ${urlPath} -> ${res.status}: ${text.slice(0, 400)}`);
  }
  return { status: res.status, body: json };
}

async function rmq(urlPath, init = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${RABBITMQ_API}${urlPath}`, {
        ...init,
        headers: {
          Authorization: RABBITMQ_AUTH,
          'Content-Type': 'application/json',
          Connection: 'close',
          ...(init.headers || {}),
        },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`RMQ ${init.method || 'GET'} ${urlPath} -> ${res.status}: ${text.slice(0, 300)}`);
      }
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await sleep(200);
    }
  }
  throw lastErr;
}

async function kcToken(username, password, realm = 'pm', clientId = 'pm-web') {
  const res = await fetch(`${KEYCLOAK_URL}/realms/${realm}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: clientId,
      username,
      password,
    }),
  });
  if (!res.ok) {
    throw new Error(`Keycloak token failed for ${username}: ${res.status} ${await res.text()}`);
  }
  return (await res.json()).access_token;
}

async function kcServiceToken() {
  const res = await fetch(`${KEYCLOAK_URL}/realms/pm/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: 'identity-service',
      client_secret: 'dev-identity-secret',
    }),
  });
  if (!res.ok) throw new Error(`identity-service token failed: ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}

async function configureKeycloakClient() {
  const adminTok = await kcToken('admin', 'admin', 'master', 'admin-cli');
  const headers = { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' };
  const clientsRes = await fetch(`${KEYCLOAK_URL}/admin/realms/pm/clients?clientId=pm-web`, { headers });
  if (!clientsRes.ok) throw new Error(`Fetch pm-web failed: ${clientsRes.status}`);
  const clients = await clientsRes.json();
  if (!clients.length) throw new Error('pm-web client not found in pm-load Keycloak');
  const client = clients[0];
  client.directAccessGrantsEnabled = true;
  client.attributes = { ...(client.attributes || {}), 'access.token.lifespan': '3600' };
  const putRes = await fetch(`${KEYCLOAK_URL}/admin/realms/pm/clients/${client.id}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(client),
  });
  if (!putRes.ok) throw new Error(`Update pm-web failed: ${putRes.status} ${await putRes.text()}`);
  console.log('[bootstrap] Configured pm-web (directAccessGrantsEnabled=true, token TTL=3600s) in pm-load Keycloak');
}

function getAllIndexSpecs() {
  // Mirrors tests/index-fixtures.ts + apps/w-manage-workflow/src/infrastructure/persistence/workflow.indexes.ts
  // Kept inline (no TS build step needed) from the exact repository specs verified at startup.
  return [
    // event_outbox
    { collection: 'event_outbox', keys: { source: 1, status: 1, createdAt: 1, seq: 1, _id: 1 }, options: { name: 'event_outbox_source_status_fifo' } },
    { collection: 'event_outbox', keys: { source: 1, destination: 1, status: 1, createdAt: 1, seq: 1, _id: 1 }, options: { name: 'event_outbox_source_destination_status_fifo' } },
    { collection: 'event_outbox', keys: { source: 1, kind: 1, destination: 1, status: 1, createdAt: 1, seq: 1, _id: 1 }, options: { name: 'event_outbox_source_kind_destination_status_fifo' } },
    // event_inbox
    { collection: 'event_inbox', keys: { processedAt: 1 }, options: { name: 'event_inbox_processed_at', expireAfterSeconds: 604800 } },
    // identity
    { collection: 'operation_receipts', keys: { createdAt: 1 }, options: { name: 'operation_receipts_createdAt' } },
    { collection: 'operation_receipts', keys: { state: 1, leaseUntil: 1 }, options: { name: 'operation_receipts_pending_lease', partialFilterExpression: { state: 'pending' } } },
    { collection: 'account_status_drifts', keys: { detectedAt: -1 }, options: { name: 'account_status_drifts_detectedAt' } },
    { collection: 'users', keys: { keycloakUserId: 1 }, options: { unique: true } },
    // authorization
    { collection: 'roles', keys: { key: 1 }, options: { unique: true } },
    { collection: 'user_roles', keys: { userId: 1 }, options: { unique: true } },
    { collection: 'user_roles', keys: { roleKey: 1 }, options: {} },
    { collection: 'user_roles', keys: { roleKey: 1, userId: 1 }, options: {} },
    { collection: 'permissions', keys: { key: 1 }, options: { unique: true } },
    // activity_logs
    { collection: 'activity_logs', keys: { occurredAt: -1, _id: -1 }, options: { name: 'activity_occurred_at_desc' } },
    { collection: 'activity_logs', keys: { 'scope.projectId': 1, occurredAt: -1, _id: -1 }, options: { name: 'activity_scope_project_occurred_at_desc' } },
    { collection: 'activity_logs', keys: { 'actor.id': 1, occurredAt: -1, _id: -1 }, options: { name: 'activity_actor_id_occurred_at_desc' } },
    { collection: 'activity_logs', keys: { 'target.type': 1, 'target.id': 1, occurredAt: -1, _id: -1 }, options: { name: 'activity_target_occurred_at_desc' } },
    { collection: 'activity_logs', keys: { type: 1, action: 1, occurredAt: -1, _id: -1 }, options: { name: 'activity_type_action_occurred_at_desc' } },
    { collection: 'activity_logs', keys: { kind: 1, occurredAt: -1, _id: -1 }, options: { name: 'activity_kind_occurred_at_desc' } },
    // approval_requests
    { collection: 'approval_requests', keys: { createdAt: -1, _id: -1 }, options: { name: 'approval_created_at_desc' } },
    { collection: 'approval_requests', keys: { status: 1, createdAt: -1, _id: -1 }, options: { name: 'approval_status_created_at_desc' } },
    { collection: 'approval_requests', keys: { status: 1, 'subject.type': 1, createdAt: -1, _id: -1 }, options: { name: 'approval_status_subject_type_created_at_desc' } },
    { collection: 'approval_requests', keys: { approvers: 1, status: 1, createdAt: -1, _id: -1 }, options: { name: 'approval_approvers_status_created_at_desc' } },
    { collection: 'approval_requests', keys: { 'requestedBy.id': 1, createdAt: -1, _id: -1 }, options: { name: 'approval_requested_by_created_at_desc' } },
    { collection: 'approval_requests', keys: { 'scope.type': 1, 'scope.id': 1, status: 1, createdAt: -1, _id: -1 }, options: { name: 'approval_scope_status_created_at_desc' } },
    { collection: 'approval_requests', keys: { 'subject.type': 1, 'subject.id': 1, status: 1 }, options: { name: 'approval_subject_status' } },
    { collection: 'approval_requests', keys: { 'subject.type': 1, 'subject.id': 1 }, options: { name: 'approval_subject_pending_unique', unique: true, partialFilterExpression: { status: 'pending' } } },
    // notifications
    { collection: 'notifications', keys: { userId: 1, createdAt: -1, _id: -1 }, options: { name: 'notification_user_created_at_desc' } },
    { collection: 'notifications', keys: { userId: 1, readAt: 1, createdAt: -1, _id: -1 }, options: { name: 'notification_user_read_at_created_at_desc' } },
    { collection: 'notifications', keys: { sourceEventId: 1, userId: 1 }, options: { name: 'notification_source_event_user_unique', unique: true } },
    // resource management
    { collection: 'task_comments', keys: { taskId: 1, createdAt: 1, _id: 1 }, options: { name: 'task_comments_oldest' } },
    { collection: 'task_comments', keys: { taskId: 1, authorId: 1 }, options: { name: 'task_comments_authors' } },
    { collection: 'resource_command_receipts', keys: { createdAt: 1 }, options: { name: 'resource_command_receipts_created_at' } },
    { collection: 'tasks', keys: { projectId: 1, number: 1 }, options: { unique: true } },
    { collection: 'tasks', keys: { createdBy: 1, idempotencyKey: 1 }, options: { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } } },
    { collection: 'tasks', keys: { projectId: 1, assigneeId: 1, status: 1 }, options: { partialFilterExpression: { deletedAt: null } } },
    { collection: 'projects', keys: { key: 1 }, options: { unique: true } },
    { collection: 'projects', keys: { createdBy: 1, idempotencyKey: 1 }, options: { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } } },
    { collection: 'project_types', keys: { code: 1 }, options: { unique: true } },
    { collection: 'task_types', keys: { code: 1 }, options: { unique: true } },
    { collection: 'project_list_view', keys: { createdAt: 1, _id: 1 }, options: {} },
    { collection: 'project_list_view', keys: { name: 1, _id: 1 }, options: { collation: { locale: 'vi', strength: 2 } } },
    { collection: 'project_list_view', keys: { key: 1, _id: 1 }, options: {} },
    { collection: 'project_list_view', keys: { status: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'project_list_view', keys: { status: 1, name: 1, _id: 1 }, options: { collation: { locale: 'vi', strength: 2 } } },
    { collection: 'project_list_view', keys: { status: 1, key: 1, _id: 1 }, options: {} },
    { collection: 'project_list_view', keys: { participantIds: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'project_list_view', keys: { participantIds: 1, name: 1, _id: 1 }, options: { collation: { locale: 'vi', strength: 2 } } },
    { collection: 'project_list_view', keys: { participantIds: 1, key: 1, _id: 1 }, options: {} },
    { collection: 'project_list_view', keys: { participantIds: 1, status: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'project_list_view', keys: { participantIds: 1, status: 1, name: 1, _id: 1 }, options: { collation: { locale: 'vi', strength: 2 } } },
    { collection: 'project_list_view', keys: { participantIds: 1, status: 1, key: 1, _id: 1 }, options: {} },
    { collection: 'project_list_view', keys: { managerId: 1 }, options: {} },
    { collection: 'project_list_view', keys: { typeId: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'project_list_view', keys: { typeId: 1, name: 1, _id: 1 }, options: { collation: { locale: 'vi', strength: 2 } } },
    { collection: 'project_list_view', keys: { typeId: 1, key: 1, _id: 1 }, options: {} },
    { collection: 'project_list_view', keys: { participantIds: 1, typeId: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'project_list_view', keys: { participantIds: 1, typeId: 1, name: 1, _id: 1 }, options: { collation: { locale: 'vi', strength: 2 } } },
    { collection: 'project_list_view', keys: { participantIds: 1, typeId: 1, key: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, status: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, status: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, assigneeId: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, assigneeId: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, priority: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, priority: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, participantIds: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, participantIds: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, participantIds: 1, status: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, participantIds: 1, status: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, participantIds: 1, assigneeId: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, participantIds: 1, assigneeId: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, participantIds: 1, priority: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, participantIds: 1, priority: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { assigneeId: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, typeId: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, typeId: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, participantIds: 1, typeId: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { projectId: 1, participantIds: 1, typeId: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { assigneeId: 1, participantIds: 1, typeId: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { assigneeId: 1, participantIds: 1, typeId: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { typeId: 1 }, options: {} },
    { collection: 'task_list_view', keys: { assigneeId: 1, participantIds: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { assigneeId: 1, participantIds: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { assigneeId: 1, participantIds: 1, status: 1, number: 1, _id: 1 }, options: {} },
    { collection: 'task_list_view', keys: { assigneeId: 1, participantIds: 1, status: 1, createdAt: 1, _id: 1 }, options: {} },
    { collection: 'time_entries', keys: { userId: 1, workDate: 1, _id: 1 }, options: {} },
    { collection: 'time_entries', keys: { projectId: 1, workDate: 1, _id: 1 }, options: {} },
    { collection: 'time_entries', keys: { projectId: 1, userId: 1, workDate: 1, _id: 1 }, options: {} },
    { collection: 'time_entries', keys: { projectId: 1, weekStart: 1 }, options: {} },
    { collection: 'time_entries', keys: { workDate: 1, _id: 1 }, options: {} },
    { collection: 'time_entries', keys: { createdBy: 1, idempotencyKey: 1 }, options: { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } } },
    { collection: 'timesheets', keys: { projectId: 1, weekStart: 1 }, options: { unique: true } },
    { collection: 'timesheets', keys: { projectId: 1, weekStart: 1, _id: 1 }, options: {} },
    { collection: 'timesheets', keys: { projectId: 1, status: 1, weekStart: 1, _id: 1 }, options: {} },
    { collection: 'budget_reservations', keys: { timesheetId: 1, status: 1 }, options: {} },
    { collection: 'budget_reservations', keys: { status: 1, expiresAt: 1 }, options: {} },
    { collection: 'task_due_reminders', keys: { taskId: 1, dueDate: 1, daysLeft: 1 }, options: { unique: true } },
    { collection: 'tasks', keys: { deletedAt: 1, dueDate: 1, _id: 1, status: 1 }, options: { partialFilterExpression: { dueDate: { $type: 'string' } } } },
    // workflows
    { collection: 'workflow_instances', keys: { status: 1, _id: -1 }, options: { name: 'workflow_instances_status_id' } },
    { collection: 'workflow_instances', keys: { type: 1, _id: -1 }, options: { name: 'workflow_instances_type_id' } },
    { collection: 'workflow_instances', keys: { status: 1, type: 1, _id: -1 }, options: { name: 'workflow_instances_status_type_id' } },
    { collection: 'workflow_instances', keys: { startedAt: -1, _id: -1 }, options: { name: 'workflow_instances_started_at' } },
    { collection: 'workflow_active', keys: { instanceId: 1 }, options: { name: 'workflow_active_instance_id', unique: true } },
  ];
}

async function createIndexes(db) {
  const specs = getAllIndexSpecs();
  let created = 0;
  for (const s of specs) {
    await db.collection(s.collection).createIndex(s.keys, s.options || {});
    created++;
  }
  console.log(`[bootstrap] Ensured ${created} MongoDB indexes`);
}

async function bindRabbitQueues() {
  const rules = JSON.parse(readFileSync(path.join(REPO_ROOT, 'config/w-notification/rules.json'), 'utf8'));
  const bindings = {
    'w-activity-log': ['#'],
    'w-notification': [...new Set(rules.map((r) => r.event))],
    'w-resource-management': ['approval_request.created', 'approval_request.approved', 'approval_request.rejected', 'user.profile_updated'],
  };
  for (const [queue, keys] of Object.entries(bindings)) {
    const deadline = Date.now() + 30_000;
    while (true) {
      try {
        await rmq(`/queues/%2F/${encodeURIComponent(queue)}`);
        for (const key of keys) {
          await rmq(`/bindings/%2F/e/pm.events/q/${encodeURIComponent(queue)}`, {
            method: 'POST',
            body: JSON.stringify({ routing_key: key }),
          });
        }
        console.log(`[bootstrap] Bound ${queue}: ${keys.length} routing key(s)`);
        break;
      } catch (err) {
        if (Date.now() > deadline) throw err;
        await sleep(1000);
      }
    }
  }
  // Log workflow bindings for confirmation.
  const wfBindings = await rmq('/queues/%2F/w-manage-workflow/bindings');
  console.log(`[bootstrap] w-manage-workflow bindings: ${wfBindings.map((b) => `${b.source}:${b.routing_key}`).join(', ')}`);
}

async function withDb(fn) {
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  try {
    return await fn(client.db('project-management'));
  } finally {
    await client.close();
  }
}

async function bootstrap() {
  verifyAllTargets();
  await configureKeycloakClient();
  await withDb((db) => createIndexes(db));
  await bindRabbitQueues();
  const adminTok = await kcToken('admin', ADMIN_PASSWORD);
  const me = await api('GET', '/me', adminTok, undefined, 200);
  console.log(`[bootstrap] Smoke test /me OK: userId=${me.body.userId}`);
  const proj = await api('GET', '/projects?limit=1', adminTok, undefined, 200);
  console.log(`[bootstrap] Smoke test /projects OK: count=${proj.body.items?.length ?? 0}`);
  const wf = await api('GET', '/workflows?limit=1', adminTok, undefined, 200);
  console.log(`[bootstrap] Smoke test /workflows OK: count=${wf.body.items?.length ?? 0}`);
}

const userCache = new Map();
async function ensureUser(adminTok, serviceTok, username, roleKey = null) {
  if (userCache.has(username)) return userCache.get(username);
  // Check if exists already in Keycloak via API list
  let freshServiceTok = await kcServiceToken();
  let userId = null;
  const searchRes = await fetch(
    `${KEYCLOAK_URL}/admin/realms/pm/users?username=${encodeURIComponent(username)}&exact=true`,
    { headers: { Authorization: `Bearer ${freshServiceTok}` } },
  );
  if (searchRes.ok) {
    const found = await searchRes.json();
    if (found.length) userId = found[0].id;
  }
  if (!userId) {
    const created = await api('POST', '/users', adminTok, {
      username,
      email: `${username}@load.invalid`,
      firstName: 'Load',
      lastName: username,
    }, 201);
    userId = created.body.userId;
  }
  const kcHeaders = { Authorization: `Bearer ${freshServiceTok}`, 'Content-Type': 'application/json' };
  const detailRes = await fetch(`${KEYCLOAK_URL}/admin/realms/pm/users/${userId}`, { headers: kcHeaders });
  if (!detailRes.ok) throw new Error(`Keycloak get user ${username} failed: ${detailRes.status}`);
  const detail = await detailRes.json();
  const pwRes = await fetch(`${KEYCLOAK_URL}/admin/realms/pm/users/${userId}/reset-password`, {
    method: 'PUT',
    headers: kcHeaders,
    body: JSON.stringify({ type: 'password', value: DEFAULT_PASSWORD, temporary: false }),
  });
  if (!pwRes.ok) throw new Error(`Keycloak reset-password ${username} failed: ${pwRes.status} ${await pwRes.text()}`);
  const updRes = await fetch(`${KEYCLOAK_URL}/admin/realms/pm/users/${userId}`, {
    method: 'PUT',
    headers: kcHeaders,
    body: JSON.stringify({
      ...detail,
      enabled: true,
      emailVerified: true,
      requiredActions: (detail.requiredActions || []).filter((a) => a !== 'UPDATE_PASSWORD'),
    }),
  });
  if (!updRes.ok) throw new Error(`Keycloak update user ${username} failed: ${updRes.status} ${await updRes.text()}`);
  if (roleKey) {
    await api('PUT', `/users/${userId}/role`, adminTok, { roleKey }, [200, 204]);
  }
  const token = await kcToken(username, DEFAULT_PASSWORD);
  const user = { userId, username, token };
  userCache.set(username, user);
  return user;
}

async function createFreshUser(adminTok, serviceTok, username, roleKey = null) {
  const created = await api('POST', '/users', adminTok, {
    username,
    email: `${username}@load.invalid`,
    firstName: 'Off',
    lastName: username,
  }, 201);
  const userId = created.body.userId;
  const freshServiceTok = await kcServiceToken();
  const kcHeaders = { Authorization: `Bearer ${freshServiceTok}`, 'Content-Type': 'application/json' };
  const detailRes = await fetch(`${KEYCLOAK_URL}/admin/realms/pm/users/${userId}`, { headers: kcHeaders });
  if (!detailRes.ok) throw new Error(`Keycloak get user ${username} failed: ${detailRes.status}`);
  const detail = await detailRes.json();
  const pwRes = await fetch(`${KEYCLOAK_URL}/admin/realms/pm/users/${userId}/reset-password`, {
    method: 'PUT',
    headers: kcHeaders,
    body: JSON.stringify({ type: 'password', value: DEFAULT_PASSWORD, temporary: false }),
  });
  if (!pwRes.ok) throw new Error(`Keycloak reset-password ${username} failed: ${pwRes.status} ${await pwRes.text()}`);
  const updRes = await fetch(`${KEYCLOAK_URL}/admin/realms/pm/users/${userId}`, {
    method: 'PUT',
    headers: kcHeaders,
    body: JSON.stringify({
      ...detail,
      enabled: true,
      emailVerified: true,
      requiredActions: (detail.requiredActions || []).filter((a) => a !== 'UPDATE_PASSWORD'),
    }),
  });
  if (!updRes.ok) throw new Error(`Keycloak update user ${username} failed: ${updRes.status} ${await updRes.text()}`);
  if (roleKey) {
    await api('PUT', `/users/${userId}/role`, adminTok, { roleKey }, [200, 204]);
  }
  return { userId, username };
}

async function poolMap(items, concurrency, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

async function getQueues() {
  const rows = await rmq('/queues/%2F');
  return rows.map((q) => ({
    name: q.name,
    messages: q.messages ?? 0,
    ready: q.messages_ready ?? 0,
    unacked: q.messages_unacknowledged ?? 0,
  }));
}

async function checkDlq() {
  const queues = await getQueues();
  const dlqs = queues.filter((q) => q.name.endsWith('.dlq'));
  const total = dlqs.reduce((s, q) => s + q.messages, 0);
  return { total, queues: Object.fromEntries(dlqs.map((q) => [q.name, q.messages])) };
}

async function waitForDrain(db, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [pending, queues] = await Promise.all([
      db.collection('event_outbox').countDocuments({ status: 'pending' }),
      getQueues(),
    ]);
    const activeMsgs = queues
      .filter((q) => !q.name.endsWith('.dlq'))
      .reduce((s, q) => s + q.messages, 0);
    if (pending === 0 && activeMsgs === 0) return { pending: 0, activeMsgs: 0 };
    await sleep(300);
  }
  const pending = await db.collection('event_outbox').countDocuments({ status: 'pending' });
  const queues = await getQueues();
  console.warn(`[drain] timeout: outbox pending=${pending}, queues=${JSON.stringify(queues.filter((q) => q.messages > 0))}`);
  return { pending, queues: queues.filter((q) => !q.name.endsWith('.dlq') && q.messages > 0) };
}

async function mongoServerCounters(db) {
  const s = await db.admin().command({ serverStatus: 1 });
  const wtUpdateConflicts = s.wiredTiger?.transaction?.['update conflicts'] ?? 0;
  const opWriteConflicts = s.metrics?.operation?.writeConflicts ?? 0;
  return {
    wtUpdateConflicts,
    opWriteConflicts,
    writeConflicts: wtUpdateConflicts + opWriteConflicts,
    txnStarted: s.transactions?.totalStarted ?? 0,
    txnCommitted: s.transactions?.totalCommitted ?? 0,
    txnAborted: s.transactions?.totalAborted ?? 0,
    retriedCommands: s.transactions?.retriedCommandsCount ?? 0,
    retriedStatements: s.transactions?.retriedStatementsCount ?? 0,
    connectionsCurrent: s.connections?.current ?? 0,
  };
}

function diffCounters(before, after, err500 = 0) {
  const wtUpdateConflicts = after.wtUpdateConflicts - before.wtUpdateConflicts;
  const opWriteConflicts = after.opWriteConflicts - before.opWriteConflicts;
  const writeConflicts = wtUpdateConflicts + opWriteConflicts;
  const txnStarted = after.txnStarted - before.txnStarted;
  const txnCommitted = after.txnCommitted - before.txnCommitted;
  const txnAborted = after.txnAborted - before.txnAborted;
  return {
    wtUpdateConflicts,
    opWriteConflicts,
    writeConflicts,
    txnStarted,
    txnCommitted,
    txnAborted,
    inferredRetries: Math.max(0, writeConflicts - err500),
    retriedCommands: after.retriedCommands - before.retriedCommands,
    retriedStatements: after.retriedStatements - before.retriedStatements,
  };
}

function readSwapMb() {
  try {
    const out = execFileSync('sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8' });
    const m = out.match(/used\s*=\s*([0-9.]+)([MGT])/);
    if (!m) return 0;
    const val = Number(m[1]);
    return m[2] === 'G' ? val * 1024 : m[2] === 'T' ? val * 1024 * 1024 : val;
  } catch {
    return -1;
  }
}

function readDockerStats() {
  try {
    const out = execFileSync(
      'docker',
      ['stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.MemPerc}}'],
      { env: DOCKER_ENV, encoding: 'utf8', timeout: 8000 },
    );
    const items = [];
    for (const line of out.trim().split('\n')) {
      if (!line.startsWith('pm-load-')) continue;
      const [name, cpu, memUsage, memPerc] = line.split('|');
      items.push({
        name,
        cpuPct: parseFloat(cpu) || 0,
        memUsage: memUsage?.split('/')[0]?.trim() || '',
        memPct: parseFloat(memPerc) || 0,
      });
    }
    return items;
  } catch {
    return [];
  }
}

function startMonitor(db, intervalMs = 1000) {
  let stopped = false;
  const peakQueueDepth = {};
  let peakOutboxPending = 0;
  let peakTotalMemPct = 0;
  let peakSwapMb = readSwapMb();
  const peakContainerCpu = {};
  let samples = 0;
  let busy = false;

  const timer = setInterval(async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const [queues, pending] = await Promise.all([
        getQueues().catch(() => []),
        db.collection('event_outbox').countDocuments({ status: 'pending' }).catch(() => 0),
      ]);
      for (const q of queues) {
        if (!peakQueueDepth[q.name] || q.messages > peakQueueDepth[q.name]) {
          peakQueueDepth[q.name] = q.messages;
        }
      }
      if (pending > peakOutboxPending) peakOutboxPending = pending;
      const swap = readSwapMb();
      if (swap > peakSwapMb) peakSwapMb = swap;
      if (samples % 3 === 0) {
        const dstats = readDockerStats();
        let sumMem = 0;
        for (const row of dstats) {
          sumMem += row.memPct;
          if (!peakContainerCpu[row.name] || row.cpuPct > peakContainerCpu[row.name]) {
            peakContainerCpu[row.name] = row.cpuPct;
          }
        }
        if (sumMem > peakTotalMemPct) peakTotalMemPct = sumMem;
      }
      samples++;
    } finally {
      busy = false;
    }
  }, intervalMs);

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      return {
        samples,
        peakQueueDepth,
        peakOutboxPending,
        peakPmLoadMemPctSum: Number(peakTotalMemPct.toFixed(2)),
        peakSwapMb: Number(peakSwapMb.toFixed(2)),
        peakContainerCpu,
      };
    },
  };
}

async function computeOutboxLag(db, sinceDate, untilDate) {
  const docs = await db
    .collection('event_outbox')
    .find(
      { createdAt: { $gte: sinceDate, $lte: untilDate } },
      { projection: { source: 1, status: 1, createdAt: 1, publishedAt: 1, attempts: 1, routingKey: 1 } },
    )
    .toArray();
  const lags = [];
  let pending = 0;
  let maxAttempts = 0;
  const bySource = {};
  for (const d of docs) {
    if (d.attempts > maxAttempts) maxAttempts = d.attempts;
    if (d.status !== 'published' || !d.publishedAt) {
      pending++;
      continue;
    }
    const lagMs = Math.max(0, d.publishedAt.getTime() - d.createdAt.getTime());
    lags.push(lagMs);
    (bySource[d.source] ||= []).push(lagMs);
  }
  lags.sort((a, b) => a - b);
  const perSource = {};
  for (const [src, arr] of Object.entries(bySource)) {
    arr.sort((a, b) => a - b);
    perSource[src] = {
      count: arr.length,
      p50Ms: percentile(arr, 50),
      p95Ms: percentile(arr, 95),
      p99Ms: percentile(arr, 99),
      maxMs: arr[arr.length - 1] ?? 0,
    };
  }
  return {
    total: docs.length,
    published: lags.length,
    pending,
    maxAttempts,
    p50Ms: percentile(lags, 50),
    p95Ms: percentile(lags, 95),
    p99Ms: percentile(lags, 99),
    maxMs: lags[lags.length - 1] ?? 0,
    perSource,
  };
}

function runK6(scriptFile, configObj, envVars, runTag) {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const cfgFile = `${runTag}-config.json`;
  const sumFile = `${runTag}-summary.json`;
  writeFileSync(path.join(RESULTS_DIR, cfgFile), JSON.stringify(configObj));
  const args = [
    'run', '--rm',
    '--network', ACTUAL_K6_NETWORK,
    '-v', `${path.join(REPO_ROOT, 'tests/load')}:/scripts:ro`,
    '-v', `${RESULTS_DIR}:/results`,
    '-e', `TARGET_URL=${K6_TARGET_URL}`,
    '-e', `MONGODB_URI=${MONGODB_URI}`,
    '-e', `CONFIG_PATH=/results/${cfgFile}`,
    '-e', `SUMMARY_PATH=/results/${sumFile}`,
  ];
  for (const [k, v] of Object.entries(envVars)) {
    args.push('-e', `${k}=${v}`);
  }
  args.push('grafana/k6:latest', 'run', '--quiet', `/scripts/${scriptFile}`);
  try {
    execFileSync('docker', args, { env: DOCKER_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 360_000 });
  } catch (err) {
    console.error(`[k6 ${runTag}] stderr:`, (err.stderr || '').slice(-1500));
    console.error(`[k6 ${runTag}] stdout:`, (err.stdout || '').slice(-1000));
    throw err;
  }
  return JSON.parse(readFileSync(path.join(RESULTS_DIR, sumFile), 'utf8'));
}

async function getDefaultTypes(adminTok) {
  const pt = await api('GET', '/project-types', adminTok, undefined, 200);
  const tt = await api('GET', '/task-types', adminTok, undefined, 200);
  return {
    projectTypeId: pt.body.items[0].id,
    taskTypeId: tt.body.items[0].id,
  };
}

const RUN_NONCE = Date.now().toString(36).slice(-4).toUpperCase();
let projSeq = 0;
function nextProjKey(prefix) {
  projSeq++;
  const raw = `${prefix}${RUN_NONCE}${projSeq}`;
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
}

async function createProject(creatorTok, key, name, managerId, projectTypeId) {
  let lastErr;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await api('POST', '/projects', creatorTok, {
        key,
        name,
        managerId,
        typeId: projectTypeId,
      }, 201);
      return res.body;
    } catch (err) {
      lastErr = err;
      if (/-> (500|503)\b/.test(err.message) && attempt < 5) {
        await sleep(100 * attempt);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function addMember(managerTok, projectId, userId) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await api('POST', `/projects/${projectId}/members`, managerTok, { userId }, [201, 409]);
      return;
    } catch (err) {
      if (/-> (500|503)\b/.test(err.message) && attempt < 5) {
        await sleep(100 * attempt);
        continue;
      }
      throw err;
    }
  }
}

async function createTask(creatorTok, projectId, title, assigneeId, taskTypeId) {
  let lastErr;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await api('POST', `/projects/${projectId}/tasks`, creatorTok, {
        title,
        assigneeId,
        typeId: taskTypeId,
      }, 201);
      return res.body;
    } catch (err) {
      lastErr = err;
      if (/-> (409|500|503)\b/.test(err.message) && attempt < 5) {
        await sleep(80 * attempt);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function waitForBreakerClosed(adminTok, last5xx) {
  if (!last5xx) return;
  const deadline = Date.now() + 40_000;
  let waited = false;
  while (Date.now() < deadline) {
    try {
      const res = await api('GET', '/projects?limit=1', adminTok);
      if (res.status === 200) {
        if (waited) console.log('[cb] gateway circuit breaker closed');
        return;
      }
    } catch {
      waited = true;
    }
    waited = true;
    await sleep(2000);
  }
  console.warn('[cb] timed out waiting for gateway circuit breaker to close');
}

function summarizeRepeats(runs) {
  return {
    repeats: runs.length,
    rps: stats(runs.map((r) => r.k6.rps)),
    p50Ms: stats(runs.map((r) => r.k6.httpReqDuration?.p50 ?? 0)),
    p95Ms: stats(runs.map((r) => r.k6.httpReqDuration?.p95 ?? 0)),
    p99Ms: stats(runs.map((r) => r.k6.httpReqDuration?.p99 ?? 0)),
    err409: stats(runs.map((r) => r.k6.counts.err409)),
    err422: stats(runs.map((r) => r.k6.counts.err422)),
    err429: stats(runs.map((r) => r.k6.counts.err429)),
    err5xx: stats(runs.map((r) => r.k6.counts.err5xx)),
    err500: stats(runs.map((r) => r.k6.counts.err500 ?? 0)),
    err503: stats(runs.map((r) => r.k6.counts.err503 ?? 0)),
    errTimeout: stats(runs.map((r) => r.k6.counts.errTimeout)),
    writeConflicts: stats(runs.map((r) => r.mongo.writeConflicts)),
    txnStarted: stats(runs.map((r) => r.mongo.txnStarted)),
    txnAborted: stats(runs.map((r) => r.mongo.txnAborted)),
    inferredRetries: stats(runs.map((r) => r.mongo.inferredRetries)),
    outboxP95Ms: stats(runs.map((r) => r.outbox.p95Ms)),
    outboxMaxMs: stats(runs.map((r) => r.outbox.maxMs)),
    dlqTotal: stats(runs.map((r) => r.dlq.total)),
    correctOk: runs.every((r) => r.correctness.ok),
    runs,
  };
}

// =========================================================================
// SCENARIO 1: COMMENTS
// =========================================================================
async function runComments(db, adminTok, serviceTok, types) {
  console.log('\n=== SCENARIO 1: COMMENTS ===');
  const results = { add: {}, delete: {} };

  // Create plain member PM + 10 member authors (no projects:manage-all so manager delete locks project!)
  const pm = await ensureUser(adminTok, serviceTok, 'c_pm', null);
  const authors = [];
  for (let i = 0; i < 10; i++) {
    authors.push(await ensureUser(adminTok, serviceTok, `c_m${i}`, null));
  }
  const addProjects = [];
  const addTasks = [];
  for (let p = 0; p < 10; p++) {
    const proj = await createProject(adminTok, nextProjKey('CM'), `Comments P${p}`, pm.userId, types.projectTypeId);
    for (const u of authors) await addMember(pm.token, proj.id, u.userId);
    addProjects.push(proj);
    for (let t = 0; t < 5; t++) {
      addTasks.push(await createTask(pm.token, proj.id, `CT ${p}-${t}`, authors[t % authors.length].userId, types.taskTypeId));
    }
  }
  const hotAddTask = await createTask(pm.token, addProjects[0].id, 'Hot Comment Task', authors[0].userId, types.taskTypeId);
  await waitForDrain(db);

  // Warmup add (5 VUs, 10s)
  console.log('[comments] warmup add-contended 5 VUs x 10s');
  runK6('comments.js', { hotTaskId: hotAddTask.id, taskIds: addTasks.map((t) => t.id), tokens: authors.map((u) => u.token) }, { MODE: 'add-contended', VUS: '5', DURATION: '10s' }, 'c-warmup');
  await waitForDrain(db);

  const vuSteps = [5, 20, 50];
  for (const mode of ['add-contended', 'add-spread']) {
    results.add[mode] = {};
    for (const vus of vuSteps) {
      const runs = [];
      for (let rep = 1; rep <= 3; rep++) {
        // Fresh task(s) per repeat so comment history size stays identical across repeats!
        let hotId = null;
        let taskIds = [];
        if (mode === 'add-contended') {
          const t = await createTask(pm.token, addProjects[0].id, `Hot ${vus}-${rep}`, authors[0].userId, types.taskTypeId);
          hotId = t.id;
          taskIds = [t.id];
        } else {
          taskIds = await poolMap(
            Array.from({ length: 50 }, (_, i) => i),
            5,
            async (i) => (await createTask(pm.token, addProjects[i % 10].id, `Spr ${vus}-${rep}-${i}`, authors[i % 10].userId, types.taskTypeId)).id,
          );
        }
        await waitForDrain(db);
        const beforeSeqs = await db.collection('tasks').find({ _id: { $in: taskIds } }, { projection: { commentLockSeq: 1 } }).toArray();
        const beforeSeqSum = beforeSeqs.reduce((s, d) => s + (d.commentLockSeq || 0), 0);
        const beforeMongo = await mongoServerCounters(db);
        const tStart = new Date();
        const mon = startMonitor(db, 1000);
        const k6 = runK6(
          'comments.js',
          { hotTaskId: hotId, taskIds, tokens: authors.map((u) => u.token) },
          { MODE: mode, VUS: String(vus), DURATION: '15s' },
          `c-${mode}-${vus}-r${rep}`,
        );
        const tEnd = new Date();
        await waitForDrain(db);
        const monitor = mon.stop();
        const afterMongo = await mongoServerCounters(db);
        const outbox = await computeOutboxLag(db, tStart, tEnd);
        const dlq = await checkDlq();
        const storedComments = await db.collection('task_comments').countDocuments({ taskId: { $in: taskIds } });
        const afterSeqs = await db.collection('tasks').find({ _id: { $in: taskIds } }, { projection: { commentLockSeq: 1 } }).toArray();
        const afterSeqSum = afterSeqs.reduce((s, d) => s + (d.commentLockSeq || 0), 0);
        const ok201 = k6.counts.ok201;
        const ok = storedComments === ok201 && (afterSeqSum - beforeSeqSum) === ok201 && dlq.total === 0;
        const run = {
          rep,
          k6,
          mongo: diffCounters(beforeMongo, afterMongo, k6.counts.err500 || 0),
          outbox,
          monitor,
          dlq,
          correctness: { ok, storedComments, ok201, commentLockSeqDelta: afterSeqSum - beforeSeqSum },
        };
        console.log(`[comments ${mode} vus=${vus} r${rep}] rps=${k6.rps.toFixed(1)} p50=${k6.httpReqDuration.p50.toFixed(1)} p95=${k6.httpReqDuration.p95.toFixed(1)} p99=${k6.httpReqDuration.p99.toFixed(1)} 201=${ok201} 409=${k6.counts.err409} 500=${k6.counts.err500} 503=${k6.counts.err503} wc=${run.mongo.writeConflicts} aborted=${run.mongo.txnAborted} stored=${storedComments} ok=${ok}`);
        runs.push(run);
        await waitForBreakerClosed(adminTok, k6.counts.err5xx);
      }
      results.add[mode][vus] = summarizeRepeats(runs);
    }
  }

  // DELETE comment: Manager-delete (member-role PM -> locks project.managerLockSeq) vs Author-delete (no project lock)
  const delProj = await createProject(adminTok, nextProjKey('CD'), 'Comment Delete Contention', pm.userId, types.projectTypeId);
  const delAuthor = authors[0];
  await addMember(pm.token, delProj.id, delAuthor.userId);
  const delTasks = await poolMap(
    Array.from({ length: 50 }, (_, i) => i),
    4,
    (i) => createTask(pm.token, delProj.id, `CD T${i}`, delAuthor.userId, types.taskTypeId),
  );
  await waitForDrain(db);

  // Each VU uses disjoint task indices (taskIdx % vus === vuIdx), so zero cross-VU task contention.
  const delPoolPerVu = { 5: 1200, 20: 400, 50: 200 }; // total 6000 / 8000 / 10000 via fast insertMany

  for (const mode of ['delete-manager', 'delete-author']) {
    results.delete[mode] = {};
    for (const vus of vuSteps) {
      const runs = [];
      for (let rep = 1; rep <= 3; rep++) {
        const perVu = delPoolPerVu[vus];
        const total = perVu * vus;
        const now = new Date();
        const docs = [];
        const vuPoolsDisjoint = Array.from({ length: vus }, () => []);
        for (let vu = 0; vu < vus; vu++) {
          const vuTasks = delTasks.filter((_, idx) => idx % vus === vu);
          const tasksForVu = vuTasks.length ? vuTasks : [delTasks[vu % delTasks.length]];
          for (let j = 0; j < perVu; j++) {
            const id = randomUUID();
            const taskId = tasksForVu[j % tasksForVu.length].id;
            docs.push({
              _id: id,
              taskId,
              authorId: delAuthor.userId,
              body: `del ${mode} ${vus} ${rep} ${vu}-${j}`,
              createdAt: new Date(now.getTime() + j),
              editedAt: null,
              deleted: false,
              version: 1,
            });
            vuPoolsDisjoint[vu].push({ taskId, commentId: id, version: 1 });
          }
        }
        await db.collection('task_comments').insertMany(docs, { ordered: false });
        const allCommentIds = docs.map((d) => d._id);
        await waitForDrain(db);
        const projBefore = await db.collection('projects').findOne({ _id: delProj.id }, { projection: { managerLockSeq: 1 } });
        const beforeMgrSeq = projBefore?.managerLockSeq || 0;
        const beforeMongo = await mongoServerCounters(db);
        const tStart = new Date();
        const mon = startMonitor(db, 1000);
        const k6 = runK6(
          'comments.js',
          { token: mode === 'delete-manager' ? pm.token : delAuthor.token, vuPools: vuPoolsDisjoint, perVu },
          { MODE: mode, VUS: String(vus), DURATION: '15s' },
          `c-${mode}-${vus}-r${rep}`,
        );
        const tEnd = new Date();
        await waitForDrain(db);
        const monitor = mon.stop();
        const afterMongo = await mongoServerCounters(db);
        const outbox = await computeOutboxLag(db, tStart, tEnd);
        const dlq = await checkDlq();
        const deletedCount = await db.collection('task_comments').countDocuments({ _id: { $in: allCommentIds }, deleted: true });
        const projAfter = await db.collection('projects').findOne({ _id: delProj.id }, { projection: { managerLockSeq: 1 } });
        const mgrSeqDelta = (projAfter?.managerLockSeq || 0) - beforeMgrSeq;
        const ok200 = k6.counts.ok200;
        const expectedMgrSeq = mode === 'delete-manager' ? ok200 : 0;
        const ok = deletedCount === ok200 && mgrSeqDelta === expectedMgrSeq && dlq.total === 0;
        const run = {
          rep,
          k6,
          mongo: diffCounters(beforeMongo, afterMongo, k6.counts.err500 || 0),
          outbox,
          monitor,
          dlq,
          correctness: { ok, deletedCount, ok200, mgrSeqDelta, expectedMgrSeq, poolExhausted: k6.extra.comment_delete_pool_exhausted || 0 },
        };
        console.log(`[comments ${mode} vus=${vus} r${rep}] rps=${k6.rps.toFixed(1)} p50=${k6.httpReqDuration.p50.toFixed(1)} p95=${k6.httpReqDuration.p95.toFixed(1)} p99=${k6.httpReqDuration.p99.toFixed(1)} 200=${ok200} 409=${k6.counts.err409} 500=${k6.counts.err500} 503=${k6.counts.err503} wc=${run.mongo.writeConflicts} aborted=${run.mongo.txnAborted} mgrLockDelta=${mgrSeqDelta} exhausted=${run.correctness.poolExhausted} ok=${ok}`);
        runs.push(run);
        await waitForBreakerClosed(adminTok, k6.counts.err5xx);
      }
      results.delete[mode][vus] = summarizeRepeats(runs);
    }
  }
  return results;
}

// =========================================================================
// SCENARIO 2: KANBAN
// =========================================================================
async function runKanban(db, adminTok, serviceTok, types) {
  console.log('\n=== SCENARIO 2: KANBAN ===');
  const results = {};
  const pm = await ensureUser(adminTok, serviceTok, 'k_pm', null);
  const members = [];
  for (let i = 0; i < 10; i++) members.push(await ensureUser(adminTok, serviceTok, `k_m${i}`, null));

  const sharedProj = await createProject(adminTok, nextProjKey('KB'), 'Kanban Shared', pm.userId, types.projectTypeId);
  for (const m of members) await addMember(pm.token, sharedProj.id, m.userId);
  const sharedTasks = await poolMap(
    Array.from({ length: 50 }, (_, i) => i),
    4,
    (i) => createTask(pm.token, sharedProj.id, `KS ${i}`, members[i % members.length].userId, types.taskTypeId),
  );

  // Spread: 50 distinct projects, 1 task each (low concurrency because createProject takes a write lock on the shared manager user doc)
  const spreadEntriesBase = await poolMap(
    Array.from({ length: 50 }, (_, i) => i),
    3,
    async (i) => {
      const p = await createProject(adminTok, nextProjKey('KS'), `Kanban Spread ${i}`, pm.userId, types.projectTypeId);
      const u = members[i % members.length];
      await addMember(pm.token, p.id, u.userId);
      const t = await createTask(pm.token, p.id, `SP ${i}`, u.userId, types.taskTypeId);
      return { projectId: p.id, taskId: t.id, token: u.token, initialVersion: t.version, initialStatus: t.status };
    },
  );
  await waitForDrain(db);

  // Warmup
  console.log('[kanban] warmup contended-task 5 VUs x 10s');
  runK6('kanban.js', { entries: [{ projectId: sharedProj.id, taskId: sharedTasks[0].id, token: members[0].token, initialVersion: sharedTasks[0].version, initialStatus: sharedTasks[0].status }] }, { MODE: 'contended-task', VUS: '5', DURATION: '10s' }, 'k-warmup');
  await waitForDrain(db);

  const vuSteps = [5, 20, 50];
  for (const mode of ['contended-task', 'contended-project', 'spread']) {
    results[mode] = {};
    for (const vus of vuSteps) {
      const runs = [];
      for (let rep = 1; rep <= 3; rep++) {
        let entries;
        if (mode === 'contended-task') {
          const doc = await db.collection('tasks').findOne({ _id: sharedTasks[0].id });
          entries = [{ projectId: sharedProj.id, taskId: sharedTasks[0].id, token: pm.token, initialVersion: doc.version, initialStatus: doc.status }];
        } else if (mode === 'contended-project') {
          const docs = await db.collection('tasks').find({ _id: { $in: sharedTasks.map((t) => t.id) } }).toArray();
          const byId = new Map(docs.map((d) => [d._id, d]));
          entries = sharedTasks.map((t, i) => {
            const d = byId.get(t.id);
            return { projectId: sharedProj.id, taskId: t.id, token: members[i % members.length].token, initialVersion: d.version, initialStatus: d.status };
          });
        } else {
          const docs = await db.collection('tasks').find({ _id: { $in: spreadEntriesBase.map((e) => e.taskId) } }).toArray();
          const byId = new Map(docs.map((d) => [d._id, d]));
          entries = spreadEntriesBase.map((e) => {
            const d = byId.get(e.taskId);
            return { ...e, initialVersion: d.version, initialStatus: d.status };
          });
        }

        const taskIds = entries.map((e) => e.taskId);
        const projIds = [...new Set(entries.map((e) => e.projectId))];
        const beforeTasks = await db.collection('tasks').find({ _id: { $in: taskIds } }, { projection: { version: 1, status: 1 } }).toArray();
        const beforeVerSum = beforeTasks.reduce((s, d) => s + d.version, 0);
        const beforeMongo = await mongoServerCounters(db);
        const tStart = new Date();
        const mon = startMonitor(db, 1000);
        const k6 = runK6('kanban.js', { entries }, { MODE: mode, VUS: String(vus), DURATION: '15s' }, `k-${mode}-${vus}-r${rep}`);
        const tEnd = new Date();
        await waitForDrain(db);
        const monitor = mon.stop();
        const afterMongo = await mongoServerCounters(db);
        const outbox = await computeOutboxLag(db, tStart, tEnd);
        const dlq = await checkDlq();

        // Correctness check: version deltas, task_list_view sync, project_list_view.taskCounts sync
        const afterTasks = await db.collection('tasks').find({ _id: { $in: taskIds } }, { projection: { version: 1, status: 1, projectId: 1 } }).toArray();
        const afterVerSum = afterTasks.reduce((s, d) => s + d.version, 0);
        const verDelta = afterVerSum - beforeVerSum;
        const moveOk = k6.extra.status_move_ok || 0;
        const afterViews = await db.collection('task_list_view').find({ _id: { $in: taskIds } }, { projection: { status: 1, sourceVersion: 1 } }).toArray();
        const viewById = new Map(afterViews.map((v) => [v._id, v]));
        let viewMismatch = 0;
        for (const t of afterTasks) {
          const v = viewById.get(t._id);
          if (!v || v.status !== t.status || v.sourceVersion !== t.version) viewMismatch++;
        }
        let countMismatch = 0;
        for (const pid of projIds) {
          const pv = await db.collection('project_list_view').findOne({ _id: pid }, { projection: { taskCounts: 1 } });
          const actual = await db.collection('tasks').aggregate([
            { $match: { projectId: pid, deletedAt: null } },
            { $group: { _id: '$status', n: { $sum: 1 } } },
          ]).toArray();
          const actualMap = Object.fromEntries(actual.map((a) => [a._id, a.n]));
          for (const st of ['todo', 'in_progress', 'in_review', 'done']) {
            if ((pv?.taskCounts?.[st] || 0) !== (actualMap[st] || 0)) countMismatch++;
          }
        }
        const ok = verDelta === moveOk && viewMismatch === 0 && countMismatch === 0 && dlq.total === 0;
        const run = {
          rep,
          k6,
          mongo: diffCounters(beforeMongo, afterMongo, k6.counts.err500 || 0),
          outbox,
          monitor,
          dlq,
          correctness: { ok, verDelta, moveOk, viewMismatch, countMismatch },
        };
        const bl = k6.extra.board_list_duration || {};
        const mv = k6.extra.status_move_duration || {};
        console.log(`[kanban ${mode} vus=${vus} r${rep}] rps=${k6.rps.toFixed(1)} moveP50=${(mv.p50 || 0).toFixed(1)} moveP95=${(mv.p95 || 0).toFixed(1)} moveP99=${(mv.p99 || 0).toFixed(1)} listP95=${(bl.p95 || 0).toFixed(1)} ok200=${moveOk} 409=${k6.extra.status_move_409 || 0} 500=${k6.counts.err500} 503=${k6.counts.err503} wc=${run.mongo.writeConflicts} aborted=${run.mongo.txnAborted} ok=${ok}`);
        runs.push(run);
        await waitForBreakerClosed(adminTok, k6.counts.err5xx);
      }
      results[mode][vus] = summarizeRepeats(runs);
    }
  }
  return results;
}

// =========================================================================
// SCENARIO 3: APPROVALS
// =========================================================================
async function seedPendingApprovals(db, adminTok, pmTok, requesterTok, projects, taskTypeId, count) {
  const createdTasks = await poolMap(
    Array.from({ length: count }, (_, i) => i),
    20,
    async (i) => {
      const pid = projects[i % projects.length].id;
      const t = await createTask(pmTok, pid, `Appr Task ${Date.now()}-${i}`, null, taskTypeId);
      const p1 = await api('POST', `/tasks/${t.id}/status`, requesterTok, { status: 'in_progress', version: t.version }, 200);
      // Create approval via requester (plain member, no approvals:decide, not PM) -> avoids autoApprove
      await api('POST', `/tasks/${t.id}/status`, requesterTok, { status: 'in_review', version: p1.body.version }, 200);
      return t.id;
    },
  );
  // Wait for w-manage-approval to ingest all pending approval requests
  const deadline = Date.now() + 90_000;
  let docs = [];
  while (Date.now() < deadline) {
    docs = await db
      .collection('approval_requests')
      .find({ 'subject.type': 'task', 'subject.id': { $in: createdTasks }, status: 'pending' }, { projection: { _id: 1, 'subject.id': 1 } })
      .toArray();
    if (docs.length === count) break;
    await sleep(400);
  }
  if (docs.length !== count) {
    throw new Error(`Expected ${count} pending approval requests, found ${docs.length}`);
  }
  await waitForDrain(db);
  return {
    taskIds: createdTasks,
    approvalIds: docs.map((d) => String(d._id)),
  };
}

async function runApprovals(db, adminTok, serviceTok, types) {
  console.log('\n=== SCENARIO 3: APPROVALS ===');
  const results = { modes: {}, explain: {} };
  const pm = await ensureUser(adminTok, serviceTok, 'a_pm', null);
  const reqUser = await ensureUser(adminTok, serviceTok, 'a_req', null);
  const seniors = [];
  for (let i = 0; i < 9; i++) {
    seniors.push(await ensureUser(adminTok, serviceTok, `a_sm${i}`, 'senior-manager'));
  }
  const approverTokens = [pm.token, ...seniors.map((s) => s.token)];
  const inboxTokens = [pm.token, seniors[0].token];

  const projects = [];
  for (let p = 0; p < 5; p++) {
    const proj = await createProject(adminTok, nextProjKey('AP'), `Approval P${p}`, pm.userId, types.projectTypeId);
    await addMember(pm.token, proj.id, reqUser.userId);
    projects.push(proj);
  }

  // Note: wait for requester to create tasks -> member creates tasks only? Check if reqUser can create tasks:
  // Actually pm creates task, reqUser is a member — can reqUser move status on unassigned task? No! Assign to reqUser so reqUser is assignee!
  // Override seedPendingApprovals to assign tasks to reqUser:
  async function seedAssignedApprovals(count) {
    const createdTasks = await poolMap(
      Array.from({ length: count }, (_, i) => i),
      5,
      async (i) => {
        const pid = projects[i % projects.length].id;
        const t = await createTask(pm.token, pid, `Appr ${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${i}`, reqUser.userId, types.taskTypeId);
        let cur = t;
        for (const st of ['in_progress', 'in_review']) {
          for (let attempt = 1; attempt <= 5; attempt++) {
            try {
              cur = (await api('POST', `/tasks/${t.id}/status`, reqUser.token, { status: st, version: cur.version }, 200)).body;
              break;
            } catch (err) {
              if (/-> (500|503)\b/.test(err.message) && attempt < 5) { await sleep(80 * attempt); continue; }
              throw err;
            }
          }
        }
        return t.id;
      },
    );
    const deadline = Date.now() + 90_000;
    let docs = [];
    while (Date.now() < deadline) {
      docs = await db
        .collection('approval_requests')
        .find({ 'subject.type': 'task', 'subject.id': { $in: createdTasks }, status: 'pending' }, { projection: { _id: 1, 'subject.id': 1 } })
        .toArray();
      if (docs.length === count) break;
      await sleep(500);
    }
    if (docs.length !== count) throw new Error(`Expected ${count} pending approvals, got ${docs.length}`);
    await waitForDrain(db);
    return { taskIds: createdTasks, approvalIds: docs.map((d) => String(d._id)) };
  }

  // Warmup
  console.log('[approvals] warmup 20 approvals');
  const warm = await seedAssignedApprovals(20);
  runK6('approvals.js', { approvalIds: warm.approvalIds, approverTokens, inboxTokens }, { MODE: 'contended', VUS: '5' }, 'a-warmup');
  await waitForDrain(db);

  // Explain inbox queries while there are some approvals in collection
  const pmExplain = await db.collection('approval_requests').find({
    status: 'pending',
    $or: [{ approvers: pm.userId }, { approverPermission: { $in: [] } }],
  }).sort({ createdAt: -1, _id: -1 }).limit(20).explain('executionStats');
  const smExplain = await db.collection('approval_requests').find({
    status: 'pending',
    $or: [{ approvers: seniors[0].userId }, { approverPermission: { $in: ['approvals:decide'] } }],
  }).sort({ createdAt: -1, _id: -1 }).limit(20).explain('executionStats');
  const fmtExplain = (ex) => ({
    winningPlan: ex.queryPlanner?.winningPlan,
    totalKeysExamined: ex.executionStats?.totalKeysExamined,
    totalDocsExamined: ex.executionStats?.totalDocsExamined,
    nReturned: ex.executionStats?.nReturned,
    executionTimeMillis: ex.executionStats?.executionTimeMillis,
  });
  results.explain = { pm: fmtExplain(pmExplain), seniorManager: fmtExplain(smExplain) };
  console.log('[approvals] explain PM:', JSON.stringify(results.explain.pm.winningPlan?.stage), 'docs=', results.explain.pm.totalDocsExamined, 'keys=', results.explain.pm.totalKeysExamined);
  console.log('[approvals] explain SM:', JSON.stringify(results.explain.seniorManager.winningPlan?.stage), 'docs=', results.explain.seniorManager.totalDocsExamined, 'keys=', results.explain.seniorManager.totalKeysExamined);

  const countFor = (mode, vus) => {
    if (mode === 'contended') return { 5: 100, 20: 60, 50: 40 }[vus]; // 500, 1200, 2000 total requests
    return { 5: 150, 20: 250, 50: 300 }[vus];
  };

  for (const mode of ['contended', 'spread']) {
    results.modes[mode] = {};
    for (const vus of [5, 20, 50]) {
      const runs = [];
      for (let rep = 1; rep <= 3; rep++) {
        const count = countFor(mode, vus);
        console.log(`[approvals ${mode} vus=${vus} r${rep}] seeding ${count} pending approvals...`);
        const { taskIds, approvalIds } = await seedAssignedApprovals(count);
        const beforeMongo = await mongoServerCounters(db);
        const tStart = new Date();
        const mon = startMonitor(db, 1000);
        const k6 = runK6('approvals.js', { approvalIds, approverTokens, inboxTokens }, { MODE: mode, VUS: String(vus) }, `a-${mode}-${vus}-r${rep}`);
        const tEnd = new Date();
        await waitForDrain(db, 90_000);
        const monitor = mon.stop();
        const afterMongo = await mongoServerCounters(db);
        const outbox = await computeOutboxLag(db, tStart, tEnd);
        const dlq = await checkDlq();

        // Wait briefly for task approval decisions to apply asynchronously
        const taskDeadline = Date.now() + 60_000;
        let doneTasks = 0;
        while (Date.now() < taskDeadline) {
          doneTasks = await db.collection('tasks').countDocuments({ _id: { $in: taskIds }, status: 'done' });
          if (doneTasks === count) break;
          await sleep(400);
        }
        const approvedDocs = await db.collection('approval_requests').countDocuments({ _id: { $in: approvalIds }, status: 'approved' });
        const approvedEvents = await db.collection('event_outbox').countDocuments({
          source: 'w-manage-approval',
          routingKey: 'approval_request.approved',
          'envelope.data.requestId': { $in: approvalIds },
        });
        const approveOk = k6.extra.approve_ok || 0;
        const ok =
          approvedDocs === approveOk &&
          approvedEvents === approveOk &&
          doneTasks === approvedDocs &&
          (k6.counts.err5xx > 0 ? approvedDocs <= count : approvedDocs === count) &&
          dlq.total === 0;
        const run = {
          rep,
          k6,
          mongo: diffCounters(beforeMongo, afterMongo, k6.counts.err500 || 0),
          outbox,
          monitor,
          dlq,
          correctness: { ok, expected: count, approveOk, approvedDocs, approvedEvents, doneTasks },
        };
        const ap = k6.extra.approve_duration || {};
        const ib = k6.extra.inbox_duration || {};
        console.log(`[approvals ${mode} vus=${vus} r${rep}] rps=${k6.rps.toFixed(1)} apprP50=${(ap.p50 || 0).toFixed(1)} apprP95=${(ap.p95 || 0).toFixed(1)} apprP99=${(ap.p99 || 0).toFixed(1)} inboxP95=${(ib.p95 || 0).toFixed(1)} ok=${approveOk}/${count} 409=${k6.extra.approve_409 || 0} 500=${k6.counts.err500} 503=${k6.counts.err503} wc=${run.mongo.writeConflicts} aborted=${run.mongo.txnAborted} done=${doneTasks} correct=${ok}`);
        runs.push(run);
        await waitForBreakerClosed(adminTok, k6.counts.err5xx);
      }
      results.modes[mode][vus] = summarizeRepeats(runs);
    }
  }
  return results;
}

// =========================================================================
// SCENARIO 4: OFFBOARDING WORKFLOW
// =========================================================================
async function runOffboarding(db, adminTok, serviceTok, types) {
  console.log('\n=== SCENARIO 4: OFFBOARDING ===');
  const results = {};
  const configs = [
    { key: '1-baseline', n: 1, mode: 'baseline' },
    { key: '5-contended', n: 5, mode: 'contended' },
    { key: '5-spread', n: 5, mode: 'spread' },
    { key: '20-contended', n: 20, mode: 'contended' },
    { key: '20-spread', n: 20, mode: 'spread' },
  ];

  // Helper to seed N users with 20 open tasks each (10 todo, 10 in_progress)
  async function seedOffboardBatch(tag, n, mode) {
    const targets = await poolMap(
      Array.from({ length: n }, (_, i) => i),
      10,
      (i) => createFreshUser(adminTok, serviceTok, `off_${tag}_${i}_${Date.now().toString(36).slice(-4)}`, null),
    );
    const projectMap = []; // per target: { projectId, managerId, managerTok }
    if (mode === 'spread') {
      const created = await poolMap(
        targets,
        5,
        async (t, i) => {
          const mgr = await ensureUser(adminTok, serviceTok, `off_mgr_${i}`, null);
          const proj = await createProject(adminTok, nextProjKey('OF'), `Off ${tag} ${i}`, mgr.userId, types.projectTypeId);
          await addMember(mgr.token, proj.id, t.userId);
          return { projectId: proj.id, managerId: mgr.userId, managerTok: mgr.token };
        },
      );
      projectMap.push(...created);
    } else {
      const mgr = await ensureUser(adminTok, serviceTok, 'off_mgr_shared', null);
      const proj = await createProject(adminTok, nextProjKey('OC'), `OffShared ${tag}`, mgr.userId, types.projectTypeId);
      for (const t of targets) await addMember(mgr.token, proj.id, t.userId);
      for (let i = 0; i < n; i++) projectMap.push({ projectId: proj.id, managerId: mgr.userId, managerTok: mgr.token });
    }
    const allTasks = [];
    await poolMap(
      targets.flatMap((t, uIdx) => Array.from({ length: 20 }, (_, k) => ({ t, uIdx, k }))),
      mode === 'spread' ? 10 : 4,
      async ({ t, uIdx, k }) => {
        const pm = projectMap[uIdx];
        const task = await createTask(pm.managerTok, pm.projectId, `OF ${tag}-${uIdx}-${k}`, t.userId, types.taskTypeId);
        if (k >= 10) {
          for (let attempt = 1; attempt <= 5; attempt++) {
            try {
              await api('POST', `/tasks/${task.id}/status`, pm.managerTok, { status: 'in_progress', version: task.version }, 200);
              break;
            } catch (err) {
              if (/-> (500|503)\b/.test(err.message) && attempt < 5) { await sleep(80 * attempt); continue; }
              throw err;
            }
          }
        }
        allTasks.push({ taskId: task.id, targetId: t.userId, expectedManagerId: pm.managerId });
      },
    );
    await waitForDrain(db);
    return { targets, projectMap, allTasks };
  }

  // Warmup: 1 offboarding
  console.log('[offboarding] warmup 1 user x 20 tasks');
  const warm = await seedOffboardBatch('warm', 1, 'baseline');
  runK6('offboarding.js', { targets: warm.targets.map((t) => t.userId), adminToken: adminTok }, {}, 'o-warmup');
  await waitForDrain(db);

  for (const cfg of configs) {
    const runs = [];
    for (let rep = 1; rep <= 3; rep++) {
      const tag = `${cfg.key}_r${rep}`;
      console.log(`[offboarding ${cfg.key} r${rep}] seeding ${cfg.n} users x 20 tasks (${cfg.mode})...`);
      const { targets, allTasks } = await seedOffboardBatch(tag, cfg.n, cfg.mode);
      const targetIds = targets.map((t) => t.userId);
      const beforeMongo = await mongoServerCounters(db);
      const tStart = new Date();
      const mon = startMonitor(db, 1000);
      const k6 = runK6('offboarding.js', { targets: targetIds, adminToken: adminTok }, {}, `o-${cfg.key}-r${rep}`);
      const tEnd = new Date();
      await waitForDrain(db, 60_000);
      const monitor = mon.stop();
      const afterMongo = await mongoServerCounters(db);
      const outbox = await computeOutboxLag(db, tStart, tEnd);
      const dlq = await checkDlq();

      // Inspect workflow_instances directly for exact server-side durations and step timings
      const wfDocs = await db
        .collection('workflow_instances')
        .find({ 'state.subject.id': { $in: targetIds } })
        .toArray();
      const statusCounts = {};
      const wfDurations = [];
      const stepDurations = {};
      for (const w of wfDocs) {
        statusCounts[w.status] = (statusCounts[w.status] || 0) + 1;
        const s = Date.parse(w.state?.startedAt || '');
        const f = Date.parse(w.state?.finishedAt || '');
        if (!Number.isNaN(s) && !Number.isNaN(f)) wfDurations.push(f - s);
        for (const st of w.state?.steps || []) {
          const d0 = Date.parse(st.attempts?.[0]?.dispatchedAt || '');
          const d1 = Date.parse(st.finishedAt || '');
          if (!Number.isNaN(d0) && !Number.isNaN(d1)) {
            (stepDurations[st.key] ||= []).push(d1 - d0);
          }
        }
      }
      wfDurations.sort((a, b) => a - b);
      const stepMedians = {};
      for (const [k, arr] of Object.entries(stepDurations)) {
        stepMedians[k] = { medianMs: median(arr), maxMs: Math.max(...arr), count: arr.length };
      }
      const activeLeft = await db.collection('workflow_active').countDocuments({
        _id: { $in: targetIds.map((id) => `offboarding:${id}`) },
      });
      const disabledUsers = await db.collection('users').countDocuments({ keycloakUserId: { $in: targetIds }, status: 'disabled' });
      const remainingRoles = await db.collection('user_roles').countDocuments({ userId: { $in: targetIds } });
      const remainingAssigned = await db.collection('tasks').countDocuments({ assigneeId: { $in: targetIds }, status: { $ne: 'done' }, deletedAt: null });
      let reassignedToMgr = 0;
      const taskDocs = await db.collection('tasks').find({ _id: { $in: allTasks.map((x) => x.taskId) } }, { projection: { assigneeId: 1 } }).toArray();
      const assigneeByTask = new Map(taskDocs.map((d) => [d._id, d.assigneeId]));
      for (const expected of allTasks) {
        if (assigneeByTask.get(expected.taskId) === expected.expectedManagerId) reassignedToMgr++;
      }
      const terminalCount = (statusCounts.completed || 0) + (statusCounts.compensated || 0) + (statusCounts.compensation_incomplete || 0);
      const ok =
        wfDocs.length === cfg.n &&
        terminalCount === cfg.n &&
        (statusCounts.completed || 0) === cfg.n &&
        activeLeft === 0 &&
        disabledUsers === cfg.n &&
        remainingRoles === 0 &&
        remainingAssigned === 0 &&
        reassignedToMgr === allTasks.length &&
        dlq.total === 0;

      const run = {
        rep,
        k6,
        mongo: diffCounters(beforeMongo, afterMongo, k6.counts.err500 || 0),
        outbox,
        monitor,
        dlq,
        workflow: {
          statusCounts,
          serverE2eMs: {
            p50: percentile(wfDurations, 50),
            p95: percentile(wfDurations, 95),
            p99: percentile(wfDurations, 99),
            max: wfDurations[wfDurations.length - 1] ?? 0,
            min: wfDurations[0] ?? 0,
          },
          stepMedians,
        },
        correctness: {
          ok,
          wfCount: wfDocs.length,
          terminalCount,
          activeLeft,
          disabledUsers,
          remainingRoles,
          remainingAssigned,
          reassignedToMgr,
          expectedReassigned: allTasks.length,
        },
      };
      const e2e = k6.extra.offboard_e2e_duration || {};
      console.log(`[offboarding ${cfg.key} r${rep}] statuses=${JSON.stringify(statusCounts)} srvP50=${run.workflow.serverE2eMs.p50}ms srvMax=${run.workflow.serverE2eMs.max}ms cliP95=${(e2e.p95 || 0).toFixed(0)}ms wc=${run.mongo.writeConflicts} aborted=${run.mongo.txnAborted} outboxP95=${outbox.p95Ms}ms dlq=${dlq.total} ok=${ok}`);
      runs.push(run);
      await waitForBreakerClosed(adminTok, k6.counts.err5xx);
    }
    results[cfg.key] = {
      ...summarizeRepeats(runs),
      serverE2eP50Ms: stats(runs.map((r) => r.workflow.serverE2eMs.p50)),
      serverE2eP95Ms: stats(runs.map((r) => r.workflow.serverE2eMs.p95)),
      serverE2eMaxMs: stats(runs.map((r) => r.workflow.serverE2eMs.max)),
    };
  }
  return results;
}

async function main() {
  const [cmd, target = 'all'] = process.argv.slice(2);
  if (cmd === 'bootstrap') {
    await bootstrap();
    return;
  }
  if (cmd !== 'run') {
    console.error('Usage: node tests/load/lib.mjs {bootstrap|run [comments|kanban|approvals|offboarding|all]}');
    process.exit(1);
  }
  verifyAllTargets();
  mkdirSync(RESULTS_DIR, { recursive: true });
  const adminTok = await kcToken('admin', ADMIN_PASSWORD);
  const serviceTok = await kcServiceToken();
  const types = await getDefaultTypes(adminTok);

  const targets = target === 'all' ? ['comments', 'kanban', 'approvals', 'offboarding'] : target.split(',');
  await withDb(async (db) => {
    for (const t of targets) {
      let data;
      if (t === 'comments') data = await runComments(db, adminTok, serviceTok, types);
      else if (t === 'kanban') data = await runKanban(db, adminTok, serviceTok, types);
      else if (t === 'approvals') data = await runApprovals(db, adminTok, serviceTok, types);
      else if (t === 'offboarding') data = await runOffboarding(db, adminTok, serviceTok, types);
      else throw new Error(`Unknown scenario: ${t}`);
      const outPath = path.join(RESULTS_DIR, `${t}.json`);
      writeFileSync(outPath, JSON.stringify({ scenario: t, generatedAt: new Date().toISOString(), data }, null, 2));
      console.log(`[saved] ${outPath}`);
    }
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
