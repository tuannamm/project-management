import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';
import {
  assertSafeTarget,
  buildSummaryHandler,
  httpRequest,
  jsonHeaders,
  recordResponse,
  safeJson,
} from './k6-common.js';

const BASE = assertSafeTarget();
const cfg = JSON.parse(open(__ENV.CONFIG_PATH || '/results/config.json'));

const addDuration = new Trend('comment_add_duration', true);
const deleteDuration = new Trend('comment_delete_duration', true);
const addOk = new Counter('comment_add_ok');
const deleteOk = new Counter('comment_delete_ok');
const deleteExhausted = new Counter('comment_delete_pool_exhausted');

const MODE = __ENV.MODE || 'add-contended';
const VUS = Number(__ENV.VUS || '5');
const DURATION = __ENV.DURATION || '20s';

export const options = MODE.startsWith('delete-')
  ? {
      scenarios: {
        del: {
          executor: 'per-vu-iterations',
          vus: VUS,
          iterations: cfg.perVu || 100,
          maxDuration: DURATION,
          gracefulStop: '15s',
        },
      },
      summaryTrendStats: ['avg', 'min', 'med', 'p(50)', 'p(95)', 'p(99)', 'max'],
    }
  : {
      vus: VUS,
      duration: DURATION,
      gracefulStop: '15s',
      summaryTrendStats: ['avg', 'min', 'med', 'p(50)', 'p(95)', 'p(99)', 'max'],
    };

const vuCursor = {};

export default function () {
  const vuIdx = exec.vu.idInTest - 1;
  if (MODE === 'add-contended' || MODE === 'add-spread') {
    const taskId = MODE === 'add-contended' ? cfg.hotTaskId : cfg.taskIds[vuIdx % cfg.taskIds.length];
    const token = cfg.tokens[vuIdx % cfg.tokens.length];
    const res = httpRequest(
      'POST',
      `${BASE}/tasks/${taskId}/comments`,
      JSON.stringify({ body: `load ${MODE} vu=${vuIdx} iter=${exec.vu.iterationInInstance}` }),
      { headers: jsonHeaders(token), timeout: '10s', tags: { op: 'comment_add' } },
    );
    recordResponse(res, addDuration);
    if (res.status === 201) addOk.add(1);
    return;
  }

  // Delete modes: each VU pulls strictly from its own disjoint comment slice.
  const pool = cfg.vuPools[vuIdx];
  if (!pool || pool.length === 0) {
    deleteExhausted.add(1);
    return;
  }
  const pos = vuCursor[vuIdx] || 0;
  if (pos >= pool.length) {
    deleteExhausted.add(1);
    return;
  }
  vuCursor[vuIdx] = pos + 1;
  const item = pool[pos];
  const token = cfg.token;
  const res = httpRequest(
    'DELETE',
    `${BASE}/tasks/${item.taskId}/comments/${item.commentId}`,
    JSON.stringify({ version: item.version }),
    { headers: jsonHeaders(token), timeout: '10s', tags: { op: 'comment_delete' } },
  );
  recordResponse(res, deleteDuration);
  if (res.status === 200) {
    const body = safeJson(res);
    if (body && body.deleted === true) deleteOk.add(1);
  }
}

export const handleSummary = buildSummaryHandler([
  'comment_add_duration',
  'comment_delete_duration',
  'comment_add_ok',
  'comment_delete_ok',
  'comment_delete_pool_exhausted',
]);
