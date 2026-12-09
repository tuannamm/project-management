import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MongoClient } from 'mongodb';
import {
  acquireTestInfra,
  type TestInfraScope,
} from '@lib-infrastructure/jest-preset/test-infra';

const REPO_ROOT = resolve(__dirname, '../../..');
const SCRIPT_PATH = resolve(
  REPO_ROOT,
  'scripts/reset-project-timesheet-data.cjs',
);
const TEMPLATES_PATH = resolve(
  REPO_ROOT,
  'config/w-notification/templates.json',
);
const RULES_PATH = resolve(
  REPO_ROOT,
  'config/w-notification/rules.json',
);

// eslint-disable-next-line @typescript-eslint/no-require-imports
const scriptModule = require(SCRIPT_PATH) as {
  APPROVAL_NOTIFICATION_LINK_TYPE: string;
  MIGRATION_ID: string;
  PROJECT_TASK_NOTIFICATION_TEMPLATES: readonly string[];
  runResetProjectTimesheetData: (options?: {
    env?: Record<string, string | undefined>;
    dryRun?: boolean;
  }) => Promise<{
    migration: string;
    dryRun: boolean;
    applied: boolean;
    alreadyApplied: boolean;
    counts: {
      approvalRequests: number;
      approvalScopes: number;
      eventInbox: number;
      activityLogs: number;
      notifications: number;
    };
  }>;
};

function buildScriptEnv(
  mongoUri: string | undefined,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'MONGODB_URI',
    'PROJECT_DATA_MIGRATIONS_COLLECTION',
    'APPROVAL_COLLECTION',
    'APPROVAL_SCOPE_COLLECTION',
    'INBOX_COLLECTION',
    'APPROVAL_CONSUMER',
    'ACTIVITY_COLLECTION',
    'NOTIFICATION_COLLECTION',
  ]) {
    delete env[key];
  }
  if (mongoUri !== undefined) {
    env.MONGODB_URI = mongoUri;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

describe('reset-project-timesheet-data script integration (shared Mongo rs0)', () => {
  let infra: TestInfraScope | undefined;
  const clients: MongoClient[] = [];

  async function openDb(prefix: string) {
    const uri = infra!.mongo!.databaseUri(
      `${prefix}_${randomUUID().slice(0, 8)}`,
    );
    const client = new MongoClient(uri);
    await client.connect();
    clients.push(client);
    return { client, db: client.db(), uri };
  }

  beforeAll(async () => {
    infra = await acquireTestInfra({
      project: 'data-migrations',
      suite: 'wipe2',
      services: ['mongo'],
    });
  }, 120_000);

  afterAll(async () => {
    for (const client of clients) {
      await client.close().catch(() => undefined);
    }
    await infra?.cleanup();
  }, 30_000);

  it('supports --dry-run, wipes only matching docs once across collections, and is a no-op on rerun', async () => {
    const { db, uri } = await openDb('cli');
    const now = new Date('2026-12-01T10:00:00.000Z');
    const approvals = db.collection<any>('approval_requests');
    const scopes = db.collection<any>('approval_scope_approvers');
    const inbox = db.collection<any>('event_inbox');
    const activities = db.collection<any>('activity_logs');
    const notifications = db.collection<any>('notifications');
    const users = db.collection<any>('users');
    const roles = db.collection<any>('roles');
    const outbox = db.collection<any>('event_outbox');

    await approvals.insertMany([
      {
        _id: 'req-task-1',
        subject: { type: 'task', id: 't1', label: 'Task 1' },
        scope: { projectId: 'proj-1', label: 'P1' },
        sourceEventId: 'evt-task-1',
        status: 'pending',
      },
      {
        _id: 'req-task-2',
        subject: { type: 'task', id: 't2', label: 'Task 2' },
        scope: { projectId: 'proj-1', label: 'P1' },
        sourceEventId: 'evt-task-2',
        status: 'approved',
      },
      {
        _id: 'req-ts-1',
        subject: { type: 'timesheet', id: 'ts1', label: 'TS 1' },
        scope: { projectId: 'proj-2', label: 'P2' },
        sourceEventId: 'evt-ts-1',
        status: 'rejected',
      },
      {
        _id: 'req-ts-2',
        subject: { type: 'timesheet', id: 'ts2', label: 'TS 2' },
        sourceEventId: 'evt-ts-2',
        status: 'pending',
      },
      {
        _id: 'req-task-shared',
        subject: { type: 'task', id: 't3', label: 'Task Shared' },
        scope: { projectId: 'proj-shared', label: 'Shared' },
        sourceEventId: 'evt-task-shared',
        status: 'pending',
      },
      {
        _id: 'req-exp-1',
        subject: { type: 'expense', id: 'exp1', label: 'Expense' },
        scope: { projectId: 'proj-other', label: 'Other' },
        sourceEventId: 'evt-exp-1',
        status: 'pending',
      },
      {
        _id: 'req-leave-1',
        subject: { type: 'leave', id: 'leave1', label: 'Leave' },
        scope: { projectId: 'proj-shared', label: 'Shared' },
        sourceEventId: 'evt-leave-1',
        status: 'approved',
      },
    ]);

    await scopes.insertMany([
      { _id: 'proj-1', approvers: ['pm-1'], revision: 1 },
      { _id: 'proj-2', approvers: ['pm-2'], revision: 2 },
      { _id: 'proj-other', approvers: ['fin-1'], revision: 1 },
      { _id: 'proj-shared', approvers: ['pm-1'], revision: 1 },
      { _id: 'proj-orphan', approvers: ['x-1'], revision: 1 },
    ]);

    await inbox.insertMany([
      { _id: 'w-manage-approval:evt-task-1', consumer: 'w-manage-approval', processedAt: now },
      { _id: 'w-manage-approval:evt-task-2', consumer: 'w-manage-approval', processedAt: now },
      { _id: 'w-manage-approval:evt-ts-1', consumer: 'w-manage-approval', processedAt: now },
      { _id: 'w-manage-approval:evt-ts-2', consumer: 'w-manage-approval', processedAt: now },
      { _id: 'w-manage-approval:evt-task-shared', consumer: 'w-manage-approval', processedAt: now },
      { _id: 'w-manage-approval:evt-exp-1', consumer: 'w-manage-approval', processedAt: now },
      { _id: 'w-manage-approval:evt-leave-1', consumer: 'w-manage-approval', processedAt: now },
      { _id: 'w-resource-management:evt-task-1', consumer: 'w-resource-management', processedAt: now },
    ]);

    await activities.insertMany([
      { _id: 'act-proj', target: { type: 'project', id: 'p1', label: 'P1' } },
      {
        _id: 'act-task',
        target: { type: 'task', id: 't1', label: 'T1' },
        scope: { projectId: 'p1', label: 'P1' },
      },
      { _id: 'act-ts', target: { type: 'timesheet', id: 'ts1', label: 'TS1' } },
      {
        _id: 'act-scope',
        target: { type: 'approval_request', id: 'a1', label: 'A1' },
        scope: { projectId: 'p1', label: 'P1' },
      },
      { _id: 'act-undef', kind: 'undefined', scope: { projectId: 'p2', label: 'P2' } },
      { _id: 'act-keep-user', target: { type: 'user', id: 'u1', label: 'Alice' } },
      {
        _id: 'act-keep-empty-scope',
        target: { type: 'role', id: 'r1', label: 'Admin' },
        scope: {},
      },
      {
        _id: 'act-keep-null-scope',
        target: { type: 'approval_request', id: 'a2', label: 'A2' },
        scope: null,
      },
      {
        _id: 'act-keep-null-pid',
        target: { type: 'approval_request', id: 'a3', label: 'A3' },
        scope: { projectId: null },
      },
      {
        _id: 'act-keep-empty-pid',
        target: { type: 'approval_request', id: 'a4', label: 'A4' },
        scope: { projectId: '' },
      },
    ]);

    await notifications.insertMany([
      { _id: 'n-link-proj', template: 'keep.tpl', link: { type: 'project', id: 'p1' } },
      { _id: 'n-link-task', template: 'keep.tpl', link: { type: 'task', id: 't1' } },
      { _id: 'n-link-ts', template: 'keep.tpl', link: { type: 'timesheet', id: 'ts1' } },
      { _id: 'n-tpl-ap-pend', template: 'approval.pending', link: { type: 'approval', id: 'req-task-1' } },
      { _id: 'n-tpl-ap-app', template: 'approval.approved', link: { type: 'approval', id: 'req-task-2' } },
      { _id: 'n-tpl-ap-rej', template: 'approval.rejected', link: { type: 'approval', id: 'req-ts-1' } },
      { _id: 'n-tpl-task-ass', template: 'task.assigned', link: { type: 'other', id: 'x1' } },
      { _id: 'n-tpl-proj-mem', template: 'project.member_added', link: { type: 'other', id: 'x2' } },
      { _id: 'n-tpl-proj-mgr', template: 'project.manager_assigned' },
      { _id: 'n-both', template: 'task.assigned', link: { type: 'task', id: 't-both' } },
      // Unrelated expense approval notifications and generic unlinked approval notifications must survive.
      { _id: 'n-keep-exp-pend', template: 'approval.pending', link: { type: 'approval', id: 'req-exp-1' } },
      { _id: 'n-keep-exp-app', template: 'approval.approved', link: { type: 'approval', id: 'req-exp-1' } },
      { _id: 'n-keep-exp-rej', template: 'approval.rejected', link: { type: 'approval', id: 'req-exp-1' } },
      { _id: 'n-keep-unlinked-ap', template: 'approval.pending' },
      { _id: 'n-keep-other', template: 'keep.tpl', link: { type: 'other', id: 'o1' } },
      { _id: 'n-keep-nolink', template: 'keep.tpl' },
    ]);

    await users.insertOne({ _id: 'user-keep', username: 'alice' });
    await roles.insertOne({ _id: 'role-keep', name: 'admin' });
    await outbox.insertOne({ _id: 'outbox-keep', status: 'published' });

    const env = buildScriptEnv(uri);

    // 1. Dry-run reports exact counts and deletes nothing.
    const dryStdout = execFileSync('node', [SCRIPT_PATH, '--dry-run'], {
      env,
      encoding: 'utf8',
    }).trim();
    const dryJson = JSON.parse(dryStdout);
    expect(Object.keys(dryJson).sort()).toEqual([
      'alreadyApplied',
      'applied',
      'counts',
      'dryRun',
      'migration',
    ]);
    expect(dryJson).toEqual({
      migration: scriptModule.MIGRATION_ID,
      dryRun: true,
      applied: false,
      alreadyApplied: false,
      counts: {
        approvalRequests: 5,
        approvalScopes: 2,
        eventInbox: 5,
        activityLogs: 5,
        notifications: 10,
      },
    });
    expect(await approvals.countDocuments()).toBe(7);
    expect(await scopes.countDocuments()).toBe(5);
    expect(await inbox.countDocuments()).toBe(8);
    expect(await activities.countDocuments()).toBe(10);
    expect(await notifications.countDocuments()).toBe(16);
    expect(
      await db.collection('project_data_migrations').countDocuments(),
    ).toBe(0);

    // 2. Real run deletes only matching rows and records marker.
    const runStdout = execFileSync('node', [SCRIPT_PATH], {
      env,
      encoding: 'utf8',
    }).trim();
    expect(JSON.parse(runStdout)).toEqual({
      migration: scriptModule.MIGRATION_ID,
      dryRun: false,
      applied: true,
      alreadyApplied: false,
      counts: {
        approvalRequests: 5,
        approvalScopes: 2,
        eventInbox: 5,
        activityLogs: 5,
        notifications: 10,
      },
    });

    expect(
      (await approvals.find({}).sort({ _id: 1 }).toArray()).map((d) => d._id),
    ).toEqual(['req-exp-1', 'req-leave-1']);
    expect(
      (await scopes.find({}).sort({ _id: 1 }).toArray()).map((d) => d._id),
    ).toEqual(['proj-orphan', 'proj-other', 'proj-shared']);
    expect(
      (await inbox.find({}).sort({ _id: 1 }).toArray()).map((d) => d._id),
    ).toEqual([
      'w-manage-approval:evt-exp-1',
      'w-manage-approval:evt-leave-1',
      'w-resource-management:evt-task-1',
    ]);
    expect(
      (await activities.find({}).sort({ _id: 1 }).toArray()).map((d) => d._id),
    ).toEqual([
      'act-keep-empty-pid',
      'act-keep-empty-scope',
      'act-keep-null-pid',
      'act-keep-null-scope',
      'act-keep-user',
    ]);
    expect(
      (await notifications.find({}).sort({ _id: 1 }).toArray()).map(
        (d) => d._id,
      ),
    ).toEqual([
      'n-keep-exp-app',
      'n-keep-exp-pend',
      'n-keep-exp-rej',
      'n-keep-nolink',
      'n-keep-other',
      'n-keep-unlinked-ap',
    ]);
    expect(await users.countDocuments()).toBe(1);
    expect(await roles.countDocuments()).toBe(1);
    expect(await outbox.countDocuments()).toBe(1);
    expect(
      await db
        .collection<any>('project_data_migrations')
        .findOne({ _id: scriptModule.MIGRATION_ID }),
    ).toBeTruthy();

    // 3. Newly created matching docs survive a rerun and post-marker dry-run reports zero.
    await approvals.insertOne({
      _id: 'req-task-new',
      subject: { type: 'task', id: 't-new', label: 'New Task' },
      scope: { projectId: 'proj-new', label: 'New' },
      sourceEventId: 'evt-new',
      status: 'pending',
    });
    await scopes.insertOne({ _id: 'proj-new', approvers: [], revision: 1 });
    await inbox.insertOne({ _id: 'w-manage-approval:evt-new', processedAt: now });
    await activities.insertOne({
      _id: 'act-new',
      target: { type: 'project', id: 'proj-new', label: 'New' },
    });
    await notifications.insertOne({
      _id: 'n-new',
      template: 'task.assigned',
      link: { type: 'task', id: 't-new' },
    });

    const rerunStdout = execFileSync('node', [SCRIPT_PATH], {
      env,
      encoding: 'utf8',
    }).trim();
    expect(JSON.parse(rerunStdout)).toEqual({
      migration: scriptModule.MIGRATION_ID,
      dryRun: false,
      applied: false,
      alreadyApplied: true,
      counts: {
        approvalRequests: 0,
        approvalScopes: 0,
        eventInbox: 0,
        activityLogs: 0,
        notifications: 0,
      },
    });
    expect(await approvals.countDocuments({ _id: 'req-task-new' })).toBe(1);
    expect(await scopes.countDocuments({ _id: 'proj-new' })).toBe(1);
    expect(
      await inbox.countDocuments({ _id: 'w-manage-approval:evt-new' }),
    ).toBe(1);
    expect(await activities.countDocuments({ _id: 'act-new' })).toBe(1);
    expect(await notifications.countDocuments({ _id: 'n-new' })).toBe(1);

    const postDryStdout = execFileSync('node', [SCRIPT_PATH, '--dry-run'], {
      env,
      encoding: 'utf8',
    }).trim();
    expect(JSON.parse(postDryStdout)).toEqual({
      migration: scriptModule.MIGRATION_ID,
      dryRun: true,
      applied: false,
      alreadyApplied: true,
      counts: {
        approvalRequests: 0,
        approvalScopes: 0,
        eventInbox: 0,
        activityLogs: 0,
        notifications: 0,
      },
    });
  }, 30_000);

  it('applies exactly once when invoked concurrently', async () => {
    const { db, uri } = await openDb('conc');
    await db.collection<any>('approval_requests').insertMany([
      {
        _id: 'conc-ts',
        subject: { type: 'timesheet', id: 'ts1', label: 'TS' },
        scope: { projectId: 'p-conc', label: 'P' },
        sourceEventId: 'e-conc',
      },
      {
        _id: 'conc-keep',
        subject: { type: 'expense', id: 'exp1', label: 'Exp' },
        sourceEventId: 'e-exp',
      },
    ]);
    await db
      .collection<any>('approval_scope_approvers')
      .insertOne({ _id: 'p-conc', approvers: [], revision: 1 });
    await db
      .collection<any>('event_inbox')
      .insertOne({ _id: 'w-manage-approval:e-conc' });
    await db
      .collection<any>('activity_logs')
      .insertOne({ _id: 'conc-act', target: { type: 'task', id: 't1' } });
    await db
      .collection<any>('notifications')
      .insertMany([
        {
          _id: 'conc-notif',
          template: 'approval.pending',
          link: { type: 'approval', id: 'conc-ts' },
        },
        {
          _id: 'conc-notif-keep-exp',
          template: 'approval.pending',
          link: { type: 'approval', id: 'conc-keep' },
        },
      ]);

    const env = buildScriptEnv(uri);
    const results = await Promise.all([
      scriptModule.runResetProjectTimesheetData({ env }),
      scriptModule.runResetProjectTimesheetData({ env }),
      scriptModule.runResetProjectTimesheetData({ env }),
    ]);

    expect(results.filter((r) => r.applied)).toEqual([
      {
        migration: scriptModule.MIGRATION_ID,
        dryRun: false,
        applied: true,
        alreadyApplied: false,
        counts: {
          approvalRequests: 1,
          approvalScopes: 1,
          eventInbox: 1,
          activityLogs: 1,
          notifications: 1,
        },
      },
    ]);
    expect(
      results.filter((r) => !r.applied && r.alreadyApplied),
    ).toHaveLength(2);
    expect(
      (await db.collection<any>('approval_requests').find({}).toArray()).map(
        (d) => d._id,
      ),
    ).toEqual(['conc-keep']);
    expect(
      await db.collection('project_data_migrations').countDocuments(),
    ).toBe(1);
    expect(
      (await db.collection<any>('notifications').find({}).toArray()).map(
        (d) => d._id,
      ),
    ).toEqual(['conc-notif-keep-exp']);
  }, 30_000);

  it('honors custom collection/consumer env vars and rejects invalid config/flags without leaking URI', async () => {
    const { db, uri } = await openDb('custom');
    await db.collection<any>('custom_approvals').insertOne({
      _id: 'ca-1',
      subject: { type: 'task', id: 't1', label: 'T1' },
      scope: { projectId: 'cp-1', label: 'P1' },
      sourceEventId: 'ce-1',
    });
    await db.collection<any>('custom_scopes').insertOne({ _id: 'cp-1' });
    await db
      .collection<any>('custom_inbox')
      .insertOne({ _id: 'custom-approval:ce-1' });
    await db
      .collection<any>('custom_activities')
      .insertOne({ _id: 'cact-1', scope: { projectId: 'cp-1' } });
    await db
      .collection<any>('custom_notifs')
      .insertOne({ _id: 'cn-1', link: { type: 'project', id: 'cp-1' } });

    // Default collections must remain untouched.
    await db
      .collection<any>('approval_requests')
      .insertOne({ _id: 'def-keep', subject: { type: 'task', id: 't' } });

    const customEnv = buildScriptEnv(uri, {
      PROJECT_DATA_MIGRATIONS_COLLECTION: 'custom_migrations',
      APPROVAL_COLLECTION: 'custom_approvals',
      APPROVAL_SCOPE_COLLECTION: 'custom_scopes',
      INBOX_COLLECTION: 'custom_inbox',
      APPROVAL_CONSUMER: 'custom-approval',
      ACTIVITY_COLLECTION: 'custom_activities',
      NOTIFICATION_COLLECTION: 'custom_notifs',
    });

    const out = execFileSync('node', [SCRIPT_PATH], {
      env: customEnv,
      encoding: 'utf8',
    }).trim();
    expect(JSON.parse(out)).toEqual({
      migration: scriptModule.MIGRATION_ID,
      dryRun: false,
      applied: true,
      alreadyApplied: false,
      counts: {
        approvalRequests: 1,
        approvalScopes: 1,
        eventInbox: 1,
        activityLogs: 1,
        notifications: 1,
      },
    });
    expect(await db.collection('custom_approvals').countDocuments()).toBe(0);
    expect(await db.collection('custom_scopes').countDocuments()).toBe(0);
    expect(await db.collection('custom_inbox').countDocuments()).toBe(0);
    expect(await db.collection('custom_activities').countDocuments()).toBe(0);
    expect(await db.collection('custom_notifs').countDocuments()).toBe(0);
    expect(await db.collection('approval_requests').countDocuments()).toBe(1);
    expect(
      await db
        .collection<any>('custom_migrations')
        .findOne({ _id: scriptModule.MIGRATION_ID }),
    ).toBeTruthy();

    // Validation errors
    const missingUri = spawnSync('node', [SCRIPT_PATH], {
      env: buildScriptEnv(undefined),
      encoding: 'utf8',
    });
    expect(missingUri.status).toBe(1);
    expect(missingUri.stderr).toContain('MONGODB_URI');

    const badUri = spawnSync('node', [SCRIPT_PATH], {
      env: buildScriptEnv('mongodb://user:secret-pass@127.0.0.1:27017/db['),
      encoding: 'utf8',
    });
    expect(badUri.status).toBe(1);
    expect(badUri.stderr).not.toContain('secret-pass');

    const blankCol = spawnSync('node', [SCRIPT_PATH], {
      env: buildScriptEnv(uri, { APPROVAL_COLLECTION: '   ' }),
      encoding: 'utf8',
    });
    expect(blankCol.status).toBe(1);
    expect(blankCol.stderr).toContain('APPROVAL_COLLECTION');

    const unknownArg = spawnSync('node', [SCRIPT_PATH, '--bogus'], {
      env: buildScriptEnv(uri),
      encoding: 'utf8',
    });
    expect(unknownArg.status).toBe(1);
    expect(unknownArg.stderr).toContain('--bogus');
  }, 30_000);

  it('matches project/task notification config and approval link shape in config/w-notification', () => {
    const rawTemplates = JSON.parse(
      readFileSync(TEMPLATES_PATH, 'utf8'),
    ) as Record<string, unknown>;
    const nonApprovalTemplates = Object.keys(rawTemplates)
      .filter((key) => !key.startsWith('approval.'))
      .sort();
    expect([...scriptModule.PROJECT_TASK_NOTIFICATION_TEMPLATES].sort()).toEqual(
      nonApprovalTemplates,
    );

    const rawRules = JSON.parse(readFileSync(RULES_PATH, 'utf8')) as Array<{
      template: string;
      link?: { type: string; id: string };
    }>;
    const approvalRules = rawRules.filter((rule) =>
      rule.template.startsWith('approval.'),
    );
    expect(approvalRules.length).toBeGreaterThan(0);
    for (const rule of approvalRules) {
      expect(rule.link).toEqual({
        type: scriptModule.APPROVAL_NOTIFICATION_LINK_TYPE,
        id: 'data.requestId',
      });
    }
  });
});
