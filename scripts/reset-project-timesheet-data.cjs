'use strict';

const { MongoClient } = require('mongodb');

const MIGRATION_ID = '2026-12-reset-project-timesheet-model';

const DEFAULT_COLLECTIONS = Object.freeze({
  migrations: 'project_data_migrations',
  approvalRequests: 'approval_requests',
  approvalScopes: 'approval_scope_approvers',
  eventInbox: 'event_inbox',
  activityLogs: 'activity_logs',
  notifications: 'notifications',
});

const DEFAULT_APPROVAL_CONSUMER = 'w-manage-approval';
const APPROVAL_SUBJECT_TYPES = Object.freeze(['task', 'timesheet']);
const ACTIVITY_TARGET_TYPES = Object.freeze(['project', 'task', 'timesheet']);
const NOTIFICATION_LINK_TYPES = Object.freeze(['project', 'task', 'timesheet']);
const APPROVAL_NOTIFICATION_LINK_TYPE = 'approval';
const PROJECT_TASK_NOTIFICATION_TEMPLATES = Object.freeze([
  'task.assigned',
  'project.member_added',
  'project.manager_assigned',
]);

const APPROVAL_REQUEST_FILTER = Object.freeze({
  'subject.type': { $in: [...APPROVAL_SUBJECT_TYPES] },
});

const SURVIVING_APPROVAL_FILTER = Object.freeze({
  'subject.type': { $nin: [...APPROVAL_SUBJECT_TYPES] },
});

const ACTIVITY_LOG_FILTER = Object.freeze({
  $or: [
    { 'target.type': { $in: [...ACTIVITY_TARGET_TYPES] } },
    { 'scope.projectId': { $exists: true, $nin: [null, ''] } },
  ],
});

const DIRECT_NOTIFICATION_FILTER = Object.freeze({
  $or: [
    { 'link.type': { $in: [...NOTIFICATION_LINK_TYPES] } },
    { template: { $in: [...PROJECT_TASK_NOTIFICATION_TEMPLATES] } },
  ],
});

const CHUNK_SIZE = 1000;

class AlreadyAppliedError extends Error {
  constructor() {
    super(`Migration ${MIGRATION_ID} already applied`);
    this.name = 'AlreadyAppliedError';
  }
}

function readNonEmpty(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed) {
    throw new Error(`${key} must be a non-empty string`);
  }
  return trimmed;
}

function resolveConfig(env = process.env) {
  const rawUri = env.MONGODB_URI;
  const mongoUri = typeof rawUri === 'string' ? rawUri.trim() : '';
  if (!mongoUri || !/^mongodb(?:\+srv)?:\/\/\S+$/.test(mongoUri)) {
    throw new Error('MONGODB_URI must be a valid mongodb or mongodb+srv URI');
  }
  try {
    new MongoClient(mongoUri);
  } catch {
    throw new Error('MONGODB_URI must be a valid mongodb or mongodb+srv URI');
  }

  return {
    mongoUri,
    migrationsCollection: readNonEmpty(
      env,
      'PROJECT_DATA_MIGRATIONS_COLLECTION',
      DEFAULT_COLLECTIONS.migrations,
    ),
    approvalCollection: readNonEmpty(
      env,
      'APPROVAL_COLLECTION',
      DEFAULT_COLLECTIONS.approvalRequests,
    ),
    approvalScopeCollection: readNonEmpty(
      env,
      'APPROVAL_SCOPE_COLLECTION',
      DEFAULT_COLLECTIONS.approvalScopes,
    ),
    inboxCollection: readNonEmpty(
      env,
      'INBOX_COLLECTION',
      DEFAULT_COLLECTIONS.eventInbox,
    ),
    approvalConsumer: readNonEmpty(
      env,
      'APPROVAL_CONSUMER',
      DEFAULT_APPROVAL_CONSUMER,
    ),
    activityCollection: readNonEmpty(
      env,
      'ACTIVITY_COLLECTION',
      DEFAULT_COLLECTIONS.activityLogs,
    ),
    notificationCollection: readNonEmpty(
      env,
      'NOTIFICATION_COLLECTION',
      DEFAULT_COLLECTIONS.notifications,
    ),
  };
}

function parseCliArgs(argv) {
  let dryRun = false;
  let help = false;
  for (const arg of argv) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else {
      throw new Error(`Unknown argument "${arg}"`);
    }
  }
  return { dryRun, help };
}

function isDuplicateKeyError(error) {
  if (!error || typeof error !== 'object') return false;
  return error.code === 11000 || error.codeName === 'DuplicateKey';
}

function isTransientTransactionError(error) {
  if (!error || typeof error !== 'object') return false;
  if (typeof error.hasErrorLabel === 'function') {
    try {
      if (error.hasErrorLabel('TransientTransactionError')) return true;
    } catch {
      // Fall back to errorLabels array inspection.
    }
  }
  return (
    Array.isArray(error.errorLabels) &&
    error.errorLabels.includes('TransientTransactionError')
  );
}

function chunkArray(items, size = CHUNK_SIZE) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function zeroCounts() {
  return {
    approvalRequests: 0,
    approvalScopes: 0,
    eventInbox: 0,
    activityLogs: 0,
    notifications: 0,
  };
}

async function resolveApprovalTargets(db, config, session) {
  const requestsCol = db.collection(config.approvalCollection);
  const findOptions = {
    projection: { _id: 1, 'scope.projectId': 1, sourceEventId: 1 },
    ...(session ? { session } : {}),
  };
  const matchedDocs = await requestsCol
    .find(APPROVAL_REQUEST_FILTER, findOptions)
    .toArray();

  const matchedRequestIds = new Set();
  const candidateProjectIds = new Set();
  const candidateSourceEventIds = new Set();
  for (const doc of matchedDocs) {
    if (doc && doc._id !== undefined && doc._id !== null) {
      if (typeof doc._id === 'string') {
        if (doc._id.trim().length > 0) {
          matchedRequestIds.add(doc._id);
        }
      } else {
        matchedRequestIds.add(String(doc._id));
      }
    }
    const projectId = doc && doc.scope ? doc.scope.projectId : undefined;
    if (typeof projectId === 'string' && projectId.trim().length > 0) {
      candidateProjectIds.add(projectId);
    }
    const sourceEventId = doc ? doc.sourceEventId : undefined;
    if (typeof sourceEventId === 'string' && sourceEventId.trim().length > 0) {
      candidateSourceEventIds.add(sourceEventId);
    }
  }

  let scopeIdsToDelete = [];
  if (candidateProjectIds.size > 0) {
    const stillReferencedProjects = new Set();
    for (const chunk of chunkArray([...candidateProjectIds])) {
      const surviving = await requestsCol
        .find(
          { ...SURVIVING_APPROVAL_FILTER, 'scope.projectId': { $in: chunk } },
          {
            projection: { _id: 0, 'scope.projectId': 1 },
            ...(session ? { session } : {}),
          },
        )
        .toArray();
      for (const doc of surviving) {
        const projectId = doc && doc.scope ? doc.scope.projectId : undefined;
        if (typeof projectId === 'string' && projectId.length > 0) {
          stillReferencedProjects.add(projectId);
        }
      }
    }
    scopeIdsToDelete = [...candidateProjectIds].filter(
      (id) => !stillReferencedProjects.has(id),
    );
  }

  let inboxIdsToDelete = [];
  if (candidateSourceEventIds.size > 0) {
    const stillReferencedEventIds = new Set();
    for (const chunk of chunkArray([...candidateSourceEventIds])) {
      const surviving = await requestsCol
        .find(
          { ...SURVIVING_APPROVAL_FILTER, sourceEventId: { $in: chunk } },
          {
            projection: { _id: 0, sourceEventId: 1 },
            ...(session ? { session } : {}),
          },
        )
        .toArray();
      for (const doc of surviving) {
        if (
          doc &&
          typeof doc.sourceEventId === 'string' &&
          doc.sourceEventId.length > 0
        ) {
          stillReferencedEventIds.add(doc.sourceEventId);
        }
      }
    }
    inboxIdsToDelete = [...candidateSourceEventIds]
      .filter((id) => !stillReferencedEventIds.has(id))
      .map((id) => `${config.approvalConsumer}:${id}`);
  }

  return {
    matchedRequestIds: [...matchedRequestIds],
    matchedRequestCount: matchedDocs.length,
    scopeIdsToDelete,
    inboxIdsToDelete,
  };
}

async function countByIdChunks(collection, ids) {
  let total = 0;
  for (const chunk of chunkArray(ids)) {
    total += await collection.countDocuments({ _id: { $in: chunk } });
  }
  return total;
}

async function deleteByIdChunks(collection, ids, session) {
  let total = 0;
  for (const chunk of chunkArray(ids)) {
    const res = await collection.deleteMany({ _id: { $in: chunk } }, { session });
    total += res.deletedCount;
  }
  return total;
}

async function countMatchingNotifications(collection, matchedRequestIds) {
  let total = await collection.countDocuments(DIRECT_NOTIFICATION_FILTER);
  for (const chunk of chunkArray(matchedRequestIds)) {
    total += await collection.countDocuments({
      'link.type': APPROVAL_NOTIFICATION_LINK_TYPE,
      'link.id': { $in: chunk },
      template: { $nin: [...PROJECT_TASK_NOTIFICATION_TEMPLATES] },
    });
  }
  return total;
}

async function deleteMatchingNotifications(
  collection,
  matchedRequestIds,
  session,
) {
  const directRes = await collection.deleteMany(DIRECT_NOTIFICATION_FILTER, {
    session,
  });
  let approvalDeleted = 0;
  for (const chunk of chunkArray(matchedRequestIds)) {
    const res = await collection.deleteMany(
      {
        'link.type': APPROVAL_NOTIFICATION_LINK_TYPE,
        'link.id': { $in: chunk },
      },
      { session },
    );
    approvalDeleted += res.deletedCount;
  }
  return directRes.deletedCount + approvalDeleted;
}

async function runResetProjectTimesheetData(options = {}) {
  const env = options.env ?? process.env;
  const dryRun = Boolean(options.dryRun);
  const clock = options.clock ?? { now: () => new Date() };
  const config = resolveConfig(env);

  const client = new MongoClient(config.mongoUri, {
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
  });

  await client.connect();
  try {
    const db = client.db();
    const migrationsCol = db.collection(config.migrationsCollection);

    if (await migrationsCol.findOne({ _id: MIGRATION_ID })) {
      return {
        migration: MIGRATION_ID,
        dryRun,
        applied: false,
        alreadyApplied: true,
        counts: zeroCounts(),
      };
    }

    if (dryRun) {
      const targets = await resolveApprovalTargets(db, config, undefined);
      const [approvalScopes, eventInbox, activityLogs, notifications] =
        await Promise.all([
          countByIdChunks(
            db.collection(config.approvalScopeCollection),
            targets.scopeIdsToDelete,
          ),
          countByIdChunks(
            db.collection(config.inboxCollection),
            targets.inboxIdsToDelete,
          ),
          db.collection(config.activityCollection).countDocuments(ACTIVITY_LOG_FILTER),
          countMatchingNotifications(
            db.collection(config.notificationCollection),
            targets.matchedRequestIds,
          ),
        ]);

      return {
        migration: MIGRATION_ID,
        dryRun: true,
        applied: false,
        alreadyApplied: false,
        counts: {
          approvalRequests: targets.matchedRequestCount,
          approvalScopes,
          eventInbox,
          activityLogs,
          notifications,
        },
      };
    }

    for (const name of [
      config.migrationsCollection,
      config.approvalCollection,
      config.approvalScopeCollection,
      config.inboxCollection,
      config.activityCollection,
      config.notificationCollection,
    ]) {
      await db.createCollection(name).catch((error) => {
        if (!error || error.code !== 48) throw error;
      });
    }

    let txResult;
    try {
      await client.withSession(async (session) => {
        await session.withTransaction(async () => {
          if (await migrationsCol.findOne({ _id: MIGRATION_ID }, { session })) {
            throw new AlreadyAppliedError();
          }

          try {
            await migrationsCol.insertOne(
              { _id: MIGRATION_ID, appliedAt: clock.now() },
              { session },
            );
          } catch (error) {
            if (isDuplicateKeyError(error) && !isTransientTransactionError(error)) {
              throw new AlreadyAppliedError();
            }
            throw error;
          }

          const targets = await resolveApprovalTargets(db, config, session);
          const reqRes = await db
            .collection(config.approvalCollection)
            .deleteMany(APPROVAL_REQUEST_FILTER, { session });
          const approvalScopes = await deleteByIdChunks(
            db.collection(config.approvalScopeCollection),
            targets.scopeIdsToDelete,
            session,
          );
          const eventInbox = await deleteByIdChunks(
            db.collection(config.inboxCollection),
            targets.inboxIdsToDelete,
            session,
          );
          const activityRes = await db
            .collection(config.activityCollection)
            .deleteMany(ACTIVITY_LOG_FILTER, { session });
          const notifications = await deleteMatchingNotifications(
            db.collection(config.notificationCollection),
            targets.matchedRequestIds,
            session,
          );

          txResult = {
            migration: MIGRATION_ID,
            dryRun: false,
            applied: true,
            alreadyApplied: false,
            counts: {
              approvalRequests: reqRes.deletedCount,
              approvalScopes,
              eventInbox,
              activityLogs: activityRes.deletedCount,
              notifications,
            },
          };
        });
      });
    } catch (error) {
      if (error instanceof AlreadyAppliedError) {
        return {
          migration: MIGRATION_ID,
          dryRun: false,
          applied: false,
          alreadyApplied: true,
          counts: zeroCounts(),
        };
      }
      throw error;
    }

    return txResult;
  } finally {
    await client.close();
  }
}

function formatUsage() {
  return [
    'Usage: node scripts/reset-project-timesheet-data.cjs [--dry-run] [--help]',
    '',
    'Required env:',
    '  MONGODB_URI                        MongoDB connection URI with target database',
    '',
    'Optional env (defaults match services):',
    `  PROJECT_DATA_MIGRATIONS_COLLECTION (default: ${DEFAULT_COLLECTIONS.migrations})`,
    `  APPROVAL_COLLECTION                (default: ${DEFAULT_COLLECTIONS.approvalRequests})`,
    `  APPROVAL_SCOPE_COLLECTION          (default: ${DEFAULT_COLLECTIONS.approvalScopes})`,
    `  INBOX_COLLECTION                   (default: ${DEFAULT_COLLECTIONS.eventInbox})`,
    `  APPROVAL_CONSUMER                  (default: ${DEFAULT_APPROVAL_CONSUMER})`,
    `  ACTIVITY_COLLECTION                (default: ${DEFAULT_COLLECTIONS.activityLogs})`,
    `  NOTIFICATION_COLLECTION            (default: ${DEFAULT_COLLECTIONS.notifications})`,
  ].join('\n');
}

function sanitizeErrorMessage(error) {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/mongodb(?:\+srv)?:\/\/\S+/gi, 'mongodb://<redacted>');
}

if (require.main === module) {
  (async () => {
    const { dryRun, help } = parseCliArgs(process.argv.slice(2));
    if (help) {
      console.log(formatUsage());
      return;
    }
    const result = await runResetProjectTimesheetData({
      env: process.env,
      dryRun,
    });
    console.log(JSON.stringify(result));
  })().catch((error) => {
    console.error(sanitizeErrorMessage(error));
    process.exitCode = 1;
  });
}

module.exports = {
  ACTIVITY_LOG_FILTER,
  ACTIVITY_TARGET_TYPES,
  APPROVAL_NOTIFICATION_LINK_TYPE,
  APPROVAL_REQUEST_FILTER,
  APPROVAL_SUBJECT_TYPES,
  DEFAULT_APPROVAL_CONSUMER,
  DEFAULT_COLLECTIONS,
  DIRECT_NOTIFICATION_FILTER,
  MIGRATION_ID,
  NOTIFICATION_LINK_TYPES,
  PROJECT_TASK_NOTIFICATION_TEMPLATES,
  SURVIVING_APPROVAL_FILTER,
  parseCliArgs,
  resolveConfig,
  runResetProjectTimesheetData,
};
