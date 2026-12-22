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

const boardDuration = new Trend('board_list_duration', true);
const moveDuration = new Trend('status_move_duration', true);
const moveOk = new Counter('status_move_ok');
const move409 = new Counter('status_move_409');
const move5xx = new Counter('status_move_5xx');
const moveOther = new Counter('status_move_other');
const boardOk = new Counter('board_list_ok');
const boardErr = new Counter('board_list_err');

const MODE = __ENV.MODE || 'contended-task';
const VUS = Number(__ENV.VUS || '5');
const DURATION = __ENV.DURATION || '20s';

export const options = {
  vus: VUS,
  duration: DURATION,
  gracefulStop: '15s',
  summaryTrendStats: ['avg', 'min', 'med', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

const vuState = {};

export default function () {
  const vuIdx = exec.vu.idInTest - 1;
  const entry =
    MODE === 'contended-task'
      ? cfg.entries[0]
      : cfg.entries[vuIdx % cfg.entries.length];
  const headers = { headers: jsonHeaders(entry.token), timeout: '10s' };

  const listRes = httpRequest(
    'GET',
    `${BASE}/projects/${entry.projectId}/tasks?sort=number&order=asc&limit=50`,
    null,
    { ...headers, tags: { op: 'board_list' } },
  );
  recordResponse(listRes, boardDuration);
  if (listRes.status === 200) boardOk.add(1);
  else boardErr.add(1);

  let targetVersion;
  let currentStatus;
  if (MODE === 'contended-task') {
    const body = safeJson(listRes);
    const items = body?.items || [];
    const found = items.find((t) => t.id === entry.taskId);
    if (!found) return;
    targetVersion = found.version;
    currentStatus = found.status;
  } else {
    if (!vuState[vuIdx]) {
      vuState[vuIdx] = { version: entry.initialVersion, status: entry.initialStatus };
    }
    targetVersion = vuState[vuIdx].version;
    currentStatus = vuState[vuIdx].status;
  }

  const nextStatus = currentStatus === 'todo' ? 'in_progress' : 'todo';
  const moveRes = httpRequest(
    'POST',
    `${BASE}/tasks/${entry.taskId}/status`,
    JSON.stringify({ status: nextStatus, version: targetVersion }),
    { ...headers, tags: { op: 'status_move' } },
  );
  recordResponse(moveRes, moveDuration);
  if (moveRes.status === 200) {
    moveOk.add(1);
    const body = safeJson(moveRes);
    if (MODE !== 'contended-task' && body && typeof body.version === 'number') {
      vuState[vuIdx] = { version: body.version, status: body.status };
    }
  } else if (moveRes.status === 409) {
    move409.add(1);
  } else if (moveRes.status >= 500) {
    move5xx.add(1);
  } else {
    moveOther.add(1);
  }
}

export const handleSummary = buildSummaryHandler([
  'board_list_duration',
  'status_move_duration',
  'status_move_ok',
  'status_move_409',
  'status_move_5xx',
  'status_move_other',
  'board_list_ok',
  'board_list_err',
]);
