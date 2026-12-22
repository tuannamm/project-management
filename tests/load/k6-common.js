import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';

export const ok200 = new Counter('ok_200');
export const ok201 = new Counter('ok_201');
export const ok2xx = new Counter('ok_2xx');
export const err409 = new Counter('err_409');
export const err422 = new Counter('err_422');
export const err429 = new Counter('err_429');
export const err5xx = new Counter('err_5xx');
export const err500 = new Counter('err_500');
export const err502 = new Counter('err_502');
export const err503 = new Counter('err_503');
export const err504 = new Counter('err_504');
export const errTimeout = new Counter('err_timeout');
export const errOther4xx = new Counter('err_other_4xx');
export const opDuration = new Trend('op_duration', true);

const FORBIDDEN_PORTS = new Set(['3000', '8081', '27017']);

function parsePort(raw) {
  const m = String(raw || '').match(/^[a-zA-Z+.-]+:\/\/(?:[^@/?#]+@)?(\[[^\]]+\]|[^:/?#]+):(\d+)(?:[/?#]|$)/);
  return m ? { host: m[1], port: m[2] } : null;
}

export function assertSafeTarget() {
  const targetUrl = __ENV.TARGET_URL || '';
  const mongoUri = __ENV.MONGODB_URI || '';
  console.log(`k6 TARGET_URL=${targetUrl}`);
  console.log(`k6 MONGODB_URI=${mongoUri}`);
  for (const [name, raw] of [['TARGET_URL', targetUrl], ['MONGODB_URI', mongoUri]]) {
    const parsed = parsePort(raw);
    if (!parsed) {
      throw new Error(`REFUSED: ${name} missing explicit host:port: ${raw}`);
    }
    if (FORBIDDEN_PORTS.has(parsed.port)) {
      throw new Error(`REFUSED: ${name} uses forbidden port ${parsed.port}: ${raw}`);
    }
  }
  return targetUrl;
}

export function recordResponse(res, trend) {
  if (trend && typeof res.timings?.duration === 'number') {
    trend.add(res.timings.duration);
  }
  const s = res.status;
  if (s === 0 || (res.error_code && res.error_code >= 1000 && res.error_code < 1100)) {
    errTimeout.add(1);
    return;
  }
  if (s === 200) {
    ok200.add(1);
    ok2xx.add(1);
  } else if (s === 201) {
    ok201.add(1);
    ok2xx.add(1);
  } else if (s >= 200 && s < 300) {
    ok2xx.add(1);
  } else if (s === 409) {
    err409.add(1);
  } else if (s === 422) {
    err422.add(1);
  } else if (s === 429) {
    err429.add(1);
  } else if (s >= 500) {
    err5xx.add(1);
    if (s === 500) err500.add(1);
    else if (s === 502) err502.add(1);
    else if (s === 503) err503.add(1);
    else if (s === 504) err504.add(1);
  } else {
    errOther4xx.add(1);
  }
}

export function jsonHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

export function safeJson(res) {
  try {
    return res.json();
  } catch {
    return null;
  }
}

function pickValues(metric) {
  if (!metric || !metric.values) return null;
  return metric.values;
}

function fmtTrend(m) {
  const v = pickValues(m);
  if (!v) return null;
  return {
    avg: v.avg ?? 0,
    min: v.min ?? 0,
    med: v.med ?? 0,
    p50: v['p(50)'] ?? v.med ?? 0,
    p95: v['p(95)'] ?? 0,
    p99: v['p(99)'] ?? 0,
    max: v.max ?? 0,
  };
}

function fmtCounter(m) {
  const v = pickValues(m);
  return v ? (v.count ?? 0) : 0;
}

export function buildSummaryHandler(extraKeys = []) {
  return function handleSummary(data) {
    const m = data.metrics || {};
    const out = {
      durationMs: data.state?.testRunDurationMs ?? 0,
      httpReqs: fmtCounter(m.http_reqs),
      rps: pickValues(m.http_reqs)?.rate ?? 0,
      httpReqDuration: fmtTrend(m.http_req_duration),
      httpReqFailedRate: pickValues(m.http_req_failed)?.rate ?? 0,
      counts: {
        ok200: fmtCounter(m.ok_200),
        ok201: fmtCounter(m.ok_201),
        ok2xx: fmtCounter(m.ok_2xx),
        err409: fmtCounter(m.err_409),
        err422: fmtCounter(m.err_422),
        err429: fmtCounter(m.err_429),
        err5xx: fmtCounter(m.err_5xx),
        err500: fmtCounter(m.err_500),
        err502: fmtCounter(m.err_502),
        err503: fmtCounter(m.err_503),
        err504: fmtCounter(m.err_504),
        errTimeout: fmtCounter(m.err_timeout),
        errOther4xx: fmtCounter(m.err_other_4xx),
      },
      extra: {},
    };
    for (const key of extraKeys) {
      if (m[key]?.type === 'trend') out.extra[key] = fmtTrend(m[key]);
      else if (m[key]?.type === 'counter') out.extra[key] = fmtCounter(m[key]);
      else if (m[key]) out.extra[key] = pickValues(m[key]);
    }
    const summaryPath = __ENV.SUMMARY_PATH || '/results/summary.json';
    return {
      [summaryPath]: JSON.stringify(out, null, 2),
    };
  };
}

export function httpRequest(method, url, body, params) {
  if (method === 'GET') return http.get(url, params);
  if (method === 'POST') return http.post(url, body, params);
  if (method === 'DELETE') return http.del(url, body, params);
  return http.request(method, url, body, params);
}
