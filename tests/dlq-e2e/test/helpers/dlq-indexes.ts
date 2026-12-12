import type { TestIndexSpec } from '@lib-infrastructure/jest-preset/test-infra';
import { indexDefinitions } from '../../../../apps/w-dlq-manager/src/infrastructure/persistence/index-definitions';

// The worker's declared inventory is the source of dlq-index-configs.json.
export const DLQ_INDEXES: readonly TestIndexSpec[] = indexDefinitions.map(
  ({ collection, name, keys, options }) => ({
    collection,
    keys,
    options: { ...options, name },
  }),
);
