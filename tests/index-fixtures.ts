import { createConnection } from 'mongoose';
import {
  createTestIndexes,
  type TestIndexSpec,
} from '@lib-infrastructure/jest-preset/test-infra';
import { OUTBOX_TEST_INDEXES } from '../apps/lib-infrastructure/libs/events/tests/index-specs';
import { ACTIVITY_LOG_TEST_INDEXES } from '../apps/w-activity-log/test/index-specs';
import { AUTHORIZATION_TEST_INDEXES } from '../apps/w-authorization/test/index-specs';
import { IDENTITY_TEST_INDEXES } from '../apps/w-identity/test/index-specs';
import { MANAGE_APPROVAL_TEST_INDEXES } from '../apps/w-manage-approval/test/index-specs';
import { NOTIFICATION_TEST_INDEXES } from '../apps/w-notification/test/index-specs';
import { RESOURCE_MANAGEMENT_TEST_INDEXES } from '../apps/w-resource-management/test/index-specs';

/**
 * E2E stacks run real services that create no indexes (w-index-generator does in production), so
 * each stack creates the indexes it needs before starting services. Creating more than a stack
 * uses is harmless; collections are created on demand.
 */
export const ALL_SERVICE_TEST_INDEXES: readonly TestIndexSpec[] = [
  ...OUTBOX_TEST_INDEXES,
  ...IDENTITY_TEST_INDEXES,
  ...AUTHORIZATION_TEST_INDEXES,
  ...ACTIVITY_LOG_TEST_INDEXES,
  ...MANAGE_APPROVAL_TEST_INDEXES,
  ...NOTIFICATION_TEST_INDEXES,
  ...RESOURCE_MANAGEMENT_TEST_INDEXES,
];

/**
 * Creates every service index (plus `extra`, for stacks that rename collections via env) in the
 * database addressed by `mongoUri`, which must name a database.
 */
export async function createAllTestIndexes(
  mongoUri: string,
  extra: readonly TestIndexSpec[] = [],
): Promise<void> {
  const connection = await createConnection(mongoUri).asPromise();
  try {
    await createTestIndexes(connection, [...ALL_SERVICE_TEST_INDEXES, ...extra]);
  } finally {
    await connection.close();
  }
}
