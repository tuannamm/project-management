import { sleep } from 'k6';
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

const startDuration = new Trend('offboard_start_duration', true);
const e2eDuration = new Trend('offboard_e2e_duration', true);
const startedOk = new Counter('offboard_started_ok');
const termCompleted = new Counter('offboard_completed');
const termCompensated = new Counter('offboard_compensated');
const termIncomplete = new Counter('offboard_compensation_incomplete');
const termTimeout = new Counter('offboard_poll_timeout');

const N = cfg.targets.length;

export const options = {
  scenarios: {
    offboard: {
      executor: 'per-vu-iterations',
      vus: N,
      iterations: 1,
      maxDuration: '5m',
      gracefulStop: '30s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

const TERMINAL = new Set(['completed', 'compensated', 'compensation_incomplete']);

export default function () {
  const vuIdx = exec.vu.idInTest - 1;
  const userId = cfg.targets[vuIdx];
  const headers = { headers: jsonHeaders(cfg.adminToken), timeout: '30s' };
  const t0 = Date.now();
  const startRes = httpRequest(
    'POST',
    `${BASE}/workflows/offboarding`,
    JSON.stringify({ userId, newManagers: {} }),
    { ...headers, tags: { op: 'offboard_start' } },
  );
  recordResponse(startRes, startDuration);
  if (startRes.status !== 200) return;
  const started = safeJson(startRes);
  const id = started?.id;
  if (!id) return;
  startedOk.add(1);

  const deadline = t0 + 240_000;
  while (Date.now() < deadline) {
    sleep(0.25);
    const pollRes = httpRequest('GET', `${BASE}/workflows/${id}`, null, {
      ...headers,
      tags: { op: 'offboard_poll' },
    });
    if (pollRes.status !== 200) continue;
    const view = safeJson(pollRes);
    if (view && TERMINAL.has(view.status)) {
      e2eDuration.add(Date.now() - t0);
      if (view.status === 'completed') termCompleted.add(1);
      else if (view.status === 'compensated') termCompensated.add(1);
      else termIncomplete.add(1);
      return;
    }
  }
  termTimeout.add(1);
}

export const handleSummary = buildSummaryHandler([
  'offboard_start_duration',
  'offboard_e2e_duration',
  'offboard_started_ok',
  'offboard_completed',
  'offboard_compensated',
  'offboard_compensation_incomplete',
  'offboard_poll_timeout',
]);
