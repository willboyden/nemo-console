// REST client for /api/v1 (ARCHITECTURE.md section 4). Errors are {error:{code,message}}; non-GET sends X-Console: 1.
export class ApiError extends Error {
  constructor(status, body = {}) {
    const e = body && typeof body === 'object' ? body.error || {} : {};
    super(e.message || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = e.code || null;
    this.body = body;
  }
}

export const CSRF_HEADER = 'X-Console';
export const SAFE_METHODS = new Set(['GET', 'HEAD']);

export function buildQuery(query) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) {
    if (v == null || v === '') continue;
    p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}
const enc = encodeURIComponent;

export function createClient({ base = '/api/v1', getKey = () => null, onUnauthorized = () => {}, fetchImpl } = {}) {
  const f = (...a) => (fetchImpl || globalThis.fetch)(...a);
  // A bearer is optional (loopback-admin trust needs none); it lives in sessionStorage only.
  const authHeaders = () => {
    const k = getKey();
    return k ? { Authorization: `Bearer ${k}` } : {};
  };
  const url = (path, query) => `${base}${path}${buildQuery(query)}`;
  const mutHeaders = (method) => (SAFE_METHODS.has(method.toUpperCase()) ? {} : { [CSRF_HEADER]: '1' });
  // After a 401 nothing is sent with the same key (or with none) until the user signs in again: every view polls on a
  // timer, and a signed-out tab used to send the refused requests forever (about 24 a minute). /health stays open: it
  // is public and tells the UI the caller's role.
  let authHeld = false;
  let heldKey = null;
  const clearAuthHold = () => {
    authHeld = false;
    heldKey = null;
  };

  async function request(method, path, { query, body, signal } = {}) {
    if (authHeld && path !== '/health' && (getKey() || null) === heldKey) {
      onUnauthorized();
      throw new ApiError(401, { error: { code: 'unauthorized', message: 'sign in to continue' } });
    }
    const hdr = { Accept: 'application/json', ...authHeaders(), ...mutHeaders(method) };
    let payload;
    if (body !== undefined) {
      hdr['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await f(url(path, query), { method, headers: hdr, body: payload, signal });
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      throw new ApiError(0, { error: { code: 'network', message: e?.message || 'unreachable' } });
    }
    if (res.status === 401) {
      authHeld = true;
      heldKey = getKey() || null;
      onUnauthorized();
    } else if (res.ok) clearAuthHold();
    if (!res.ok) {
      let b = {};
      try {
        b = await res.json();
      } catch {
        /* not json */
      }
      throw new ApiError(res.status, b);
    }
    if (res.status === 204) return null;
    return (res.headers.get?.('content-type') || '').includes('json') ? res.json() : res.text();
  }
  const get = (p, q, o) => request('GET', p, { ...o, query: q });
  const post = (p, body, o) => request('POST', p, { ...o, body: body ?? {} });
  const put = (p, body, o) => request('PUT', p, { ...o, body });
  const sys = (id) => `/systems/${enc(id)}`;

  return {
    url,
    authHeaders,
    mutHeaders,
    request,
    get,
    post,
    put,
    clearAuthHold,
    health: () => get('/health'),
    overview: () => get('/overview'),
    topology: () => get('/topology'),
    status: (id) => get(`${sys(id)}/status`),
    metrics: (id, o) => get(`${sys(id)}/metrics`, null, o),
    history: (id, key, window) => get(`${sys(id)}/metrics/history`, { key, window }),
    // Series for charts (addendum 9.13): one answer per chart. `keys` is an array (1..12 canonical keys) or a comma string;
    // `split` draws one line per label variant; `window` is 15m|1h|24h|7d.
    series: (id, { keys, window = '1h', split = false }, o) => get(`${sys(id)}/metrics/series`, { keys: [].concat(keys).join(','), window, split: split ? 1 : 0 }, o),
    // GPU telemetry fleet heatmap (addendum 9.14): per-GPU history of every DCGM host Prometheus scrapes. q = {metric, window}.
    fleet: (q, o) => get(`${sys('dcgm')}/fleet`, q, o),
    // Wave 4 (addendum 9.16), all read-only GETs. The rail pipeline of each served Guardrails config; the policy decisions in one OpenShell sandbox's log (`sandbox` must be in
    // the gateway's current list, else 404; at most 2000 rows); the audit summary of the last 24h | 7d | 30d (admin). The audit LOG takes since / until (epoch s), actor, status
    // (ok|error) and system through `audit(q)`.
    rails: (o) => get(`${sys('guardrails')}/rails`, null, o),
    decisions: (sandbox, limit = 2000, o) => get(`${sys('openshell')}/decisions`, { sandbox, limit }, o),
    auditSummary: (window, o) => get('/audit/summary', { window }, o),
    // Nemotron Decision (addendum 9.18). The decision log (metadata only) q = {window: 1h|24h|7d, client, purpose, limit 1..500}; what the operator measured on their own data; one decision through the
    // recording gateway (admin, never stored): body {state, questions, layout?, purpose?}.
    decisionLog: (q, o) => get(`${sys('decision')}/decision-log`, q, o),
    decisionEvals: (o) => get(`${sys('decision')}/decision-evals`, null, o),
    decide: (body, o) => post(`${sys('decision')}/decide`, body, o),
    events: (id, limit = 50) => get(`${sys(id)}/events`, { limit }),
    configList: (id) => get(`${sys(id)}/config`),
    config: (id, file) => get(`${sys(id)}/config/${enc(file)}`),
    validate: (id, file, content) => post(`${sys(id)}/config/${enc(file)}/validate`, { content }),
    apply: (id, file, body) => post(`${sys(id)}/config/${enc(file)}/apply`, { ...body, confirm: true }),
    configHistory: (id, file) => get(`${sys(id)}/config/${enc(file)}/history`),
    rollback: (id, file, revision_id) => post(`${sys(id)}/config/${enc(file)}/rollback`, { revision_id, confirm: true }),
    params: (id) => get(`${sys(id)}/params`),
    previewParams: (id, values) => post(`${sys(id)}/params/preview`, { values }),
    applyParams: (id, values) => put(`${sys(id)}/params`, { values, confirm: true }),
    actions: (id) => get(`${sys(id)}/actions`),
    runAction: (id, action, params, confirm) => post(`${sys(id)}/actions/${enc(action)}`, { params: params || {}, confirm: !!confirm }),
    playground: (id) => get(`${sys(id)}/playground`),
    // Relay trace explorer (addendum 9.12). Read-only GETs; `o` may carry an AbortSignal ({signal}).
    traceIndex: (o) => get(`${sys('relay')}/traces/index`, null, o),
    traces: (q, o) => get(`${sys('relay')}/traces`, q, o),
    trace: (id, o) => get(`${sys('relay')}/traces/${enc(id)}`, null, o),
    spanContent: (traceId, spanId, q, o) => get(`${sys('relay')}/traces/${enc(traceId)}/spans/${enc(spanId)}/content`, q, o),
    sessions: (q, o) => get(`${sys('relay')}/sessions`, q, o),
    session: (key, o) => get(`${sys('relay')}/sessions/${enc(key)}`, null, o),
    analytics: (q, o) => get(`${sys('relay')}/analytics`, q, o),
    trajectories: (q, o) => get(`${sys('relay')}/trajectories`, q, o),
    trajectory: (id, q, o) => get(`${sys('relay')}/trajectories/${enc(id)}`, q, o),
    stepContent: (id, step, q, o) => get(`${sys('relay')}/trajectories/${enc(id)}/steps/${enc(step)}/content`, q, o),
    capture: (o) => get(`${sys('relay')}/capture`, null, o),
    // Relay runtime diagnostics (addendum 9.17), admin only (a viewer gets 403): counters and recent events of the gateway's own runtime.
    diagnostics: (o) => get(`${sys('relay')}/diagnostics`, null, o),
    routingSummary: (window) => get('/routing/summary', { window }),
    audit: (q) => get('/audit', q),
    settings: () => get('/settings'),
    saveSettings: (body) => put('/settings', body),
  };
}
