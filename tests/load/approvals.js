import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';
import {
  assertSafeTarget,
  buildSummaryHandler,
  httpRequest,
  jsonHeaders,
  recordResponse,
} from './k6-common.js';

const BASE = assertSafeTarget();
const cfg = JSON.parse(open(__ENV.CONFIG_PATH || '/results/config.json'));

const approveDuration = new Trend('approve_duration', true);
const inboxDuration = new Trend('inbox_duration', true);
const approveOk = new Counter('approve_ok');
const approve409 = new Counter('approve_409');
const approve5xx = new Counter('approve_5xx');
const approveOther = new Counter('approve_other');
const inboxOk = new Counter('inbox_ok');
const inboxErr = new Counter('inbox_err');

const MODE = __ENV.MODE || 'contended';
const VUS = Number(__ENV.VUS || '5');
const INBOX_VUS = Math.max(2, Math.floor(VUS / 4));
const INBOX_DURATION = __ENV.INBOX_DURATION || '10s';
const TOTAL_APPROVALS = cfg.approvalIds.length;
const TOTAL_DECIDE_ITERS = MODE === 'contended' ? TOTAL_APPROVALS * VUS : TOTAL_APPROVALS;

export const options = {
  scenarios: {
    decide: {
      executor: 'shared-iterations',
      vus: VUS,
      iterations: TOTAL_DECIDE_ITERS,
      maxDuration: '3m',
      exec: 'decide',
      gracefulStop: '15s',
    },
    inbox: {
      executor: 'constant-vus',
      vus: INBOX_VUS,
      duration: INBOX_DURATION,
      exec: 'inbox',
      gracefulStop: '5s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

export function decide() {
  const iter = exec.scenario.iterationInTest;
  const idx = MODE === 'contended' ? Math.floor(iter / VUS) : iter;
  const approvalId = cfg.approvalIds[idx];
  const vuIdx = exec.vu.idInTest - 1;
  const token = cfg.approverTokens[vuIdx % cfg.approverTokens.length];
  const res = httpRequest(
    'POST',
    `${BASE}/approvals/${approvalId}/approve`,
    JSON.stringify({}),
    { headers: jsonHeaders(token), timeout: '10s', tags: { op: 'approve' } },
  );
  recordResponse(res, approveDuration);
  if (res.status === 200) approveOk.add(1);
  else if (res.status === 409) approve409.add(1);
  else if (res.status >= 500) approve5xx.add(1);
  else approveOther.add(1);
}

export function inbox() {
  const vuIdx = exec.vu.idInTest - 1;
  const token = cfg.inboxTokens[vuIdx % cfg.inboxTokens.length];
  const res = httpRequest(
    'GET',
    `${BASE}/approvals?limit=20`,
    null,
    { headers: jsonHeaders(token), timeout: '10s', tags: { op: 'inbox' } },
  );
  recordResponse(res, inboxDuration);
  if (res.status === 200) inboxOk.add(1);
  else inboxErr.add(1);
}

export const handleSummary = buildSummaryHandler([
  'approve_duration',
  'inbox_duration',
  'approve_ok',
  'approve_409',
  'approve_5xx',
  'approve_other',
  'inbox_ok',
  'inbox_err',
]);
