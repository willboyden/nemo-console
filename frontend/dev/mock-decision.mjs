// MOCK of the Nemotron Decision system (docs/ARCHITECTURE.md addendum 9.18): its status, metrics, actions and read-only files, the decision log, the operator's evaluations and one decision.
// MOCK-ONLY: every number, name and trace id is invented (a seeded generator, so two requests agree); the SHAPES follow the contract. Modes (/__dev/decision?log=&state=&evals=):
//   log    ok | empty | truncated (the read budget ended before the window did) | hostile (markup, very long names, missing optional fields) | error (a 500)
//   state  up | down | loading | not_installed          evals  none | some

export const LOG_MODES = ['ok', 'empty', 'truncated', 'hostile', 'error'];
export const STATE_MODES = ['up', 'down', 'loading', 'not_installed'];
export const EVAL_MODES = ['none', 'some'];
export const LOG_WINDOWS = { '1h': [3600, 60], '24h': [86400, 900], '7d': [604800, 7200] };
const SLUG = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const LAYOUTS = ['state_sees_own_question', 'state_sees_no_questions'];
const BINS = 20;
const LOW = 0.7;

const rng = (seed) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
};
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const hex = (u, n) => Array.from({ length: n }, () => Math.floor(u() * 16).toString(16)).join('');

// what each made-up caller asks: [client, purpose, weight, questions: [id, type, options, how sure (0..1)]]
const CALLERS = [
  ['support-bot', 'triage', 5, [['team', 'choice', ['billing', 'application', 'access'], 0.85], ['urgent', 'noul', null, 0.8], ['severity', 'score', ['0', '1', '2', '3'], 0.6]]], // prettier-ignore
  ['coding-agent', 'tool-call-review', 7, [['effect', 'choice', ['read_only', 'local_change', 'sends_data_out', 'destroys_data'], 0.93], ['needs_human', 'noul', null, 0.9]]], // prettier-ignore
  ['web-reader', 'injection-screen', 3, [['injection', 'noul', null, 0.95]]],
  ['unlabelled', 'unlabelled', 1, [['tool', 'choice', Array.from({ length: 24 }, (_, i) => `tool_${String(i + 1).padStart(2, '0')}`), 0.45]]],
];

function answer([id, type, options, sure], u) {
  const names = type === 'noul' ? ['yes', 'no'] : options;
  const raw = names.map(() => -Math.log(1 - u() * 0.999));
  const win = type === 'noul' ? (u() < 0.28 ? 0 : 1) : Math.min(names.length - 1, Math.floor(u() * u() * names.length));
  const top = Math.min(0.9995, Math.max(1 / names.length + 0.02, sure + (1 - sure) * (u() * 1.7 - 0.9) * (u() < 0.85 ? 1 : 2)));
  const rest = raw.reduce((a, v, i) => a + (i === win ? 0 : v), 0);
  const probs = names.map((n, i) => [n, i === win ? top : ((1 - top) * raw[i]) / rest]).sort((a, b) => b[1] - a[1]);
  const p = probs[0][1];
  const a = {
    id,
    type,
    options: names.length,
    picked: probs[0][0],
    p_top: r6(p),
    margin: r6(p - probs[1][1]),
    confidence: r6(p),
    top: probs.slice(0, 8).map(([n, v]) => [n, r6(v)]),
  };
  if (type === 'noul') a.value = r6(probs.find(([n]) => n === 'yes')[1]);
  if (type === 'score') a.value = r6(probs.reduce((s, [n, v]) => s + Number(n) * v, 0));
  return a;
}

/** Seven days of made-up decisions, newest first; built once per server start. */
let store = null;
function records(now) {
  if (store) return store;
  const u = rng(20261215);
  const out = [];
  const total = CALLERS.reduce((a, c) => a + c[2], 0);
  let ts = now - 25;
  while (ts > now - 7 * 86400) {
    let w = u() * total;
    const c = CALLERS.find((x) => (w -= x[2]) < 0) ?? CALLERS[0];
    const failed = u() < 0.02;
    const answers = failed ? [] : c[3].map((q) => answer(q, u));
    const engine = 11 + u() * 9 + c[3].length * 2 + (u() < 0.04 ? 60 + u() * 90 : 0);
    const chars = Math.round(120 + u() * u() * 9000);
    const rec = {
      ts: Math.round(ts * 1000) / 1000,
      trace_id: hex(u, 32),
      client: c[0],
      purpose: c[1],
      status: failed ? (u() < 0.5 ? 422 : 502) : 200,
      duration_ms: r6(engine + 0.6 + u() * 1.4),
      engine_ms: r6(engine),
      state_kind: c[1] === 'injection-screen' ? 'text' : 'json',
      state_chars: chars,
      layout: u() < 0.2 ? LAYOUTS[1] : 'default',
      questions: c[3].length,
      answers,
    };
    if (!failed) {
      rec.input_tokens = Math.round(chars / 3.8) + 90 * c[3].length;
      rec.model = 'nemotron-3.5-decision-8b';
      rec.min_p_top = Math.min(...answers.map((a) => a.p_top));
    }
    out.push(rec);
    // busier by day than by night, with pauses
    const day = 0.55 + 0.45 * Math.sin((ts / 86400) * 6.283);
    ts -= (20 + u() * 420) / Math.max(0.12, day) + (u() < 0.03 ? 3600 * 2 * u() : 0);
  }
  store = out;
  return out;
}

const HOSTILE = '<img src=x onerror=alert(1)>';
function hostile(now) {
  return [
    { ts: now - 40, trace_id: 'a'.repeat(32), client: 'probe', purpose: 'markup', status: 200, duration_ms: 12.5, engine_ms: 11, state_kind: 'text', state_chars: 12, layout: 'other', questions: 70,
      answers: [{ id: HOSTILE, type: 'choice', options: 3, picked: '"><script>alert(1)</script>', p_top: 0.51, margin: 0.2, top: [['"><script>alert(1)</script>', 0.51], [HOSTILE, 0.31], ['x'.repeat(80), 0.18]] }, { id: 'no_numbers', type: 'other', options: 0, top: [] }] }, // prettier-ignore
    {
      ts: now - 90,
      trace_id: 'b'.repeat(32),
      client: 'unlabelled',
      purpose: 'unlabelled',
      status: 504,
      duration_ms: 60000,
      engine_ms: 60000,
      state_kind: 'json',
      state_chars: 0,
      layout: 'default',
      questions: 1,
      answers: [],
    },
  ];
}

const quantile = (v, q) => (v.length ? v[Math.min(v.length - 1, Math.floor(q * v.length))] : null);
const spread = (list) => {
  const v = [...list].sort((a, b) => a - b);
  return v.length ? { p50: quantile(v, 0.5), p95: quantile(v, 0.95), p99: quantile(v, 0.99), max: v.at(-1) } : null;
};
const tally = (list) => {
  const m = new Map();
  for (const x of list) m.set(x, (m.get(x) || 0) + 1);
  return [...m].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
};

/** `GET /systems/decision/decision-log`: {status, body}. `sp` = URLSearchParams. */
export function decisionLog(sp, now, mode = 'ok') {
  const bad = (message) => ({ status: 422, body: { error: { code: 'invalid_request', message } } });
  if (mode === 'error') return { status: 500, body: { error: { code: 'internal', message: 'the decision log could not be read (mock)' } } };
  const window = sp.get('window') || '24h';
  if (!(window in LOG_WINDOWS)) return bad("window must be one of '1h', '24h', '7d'");
  const client = sp.get('client') || '',
    purpose = sp.get('purpose') || '';
  for (const [k, v] of [
    ['client', client],
    ['purpose', purpose],
  ])
    if (v && !SLUG.test(v)) return bad(`${k} must be a label such as my-agent (a-z, 0-9 and . _ -)`);
  const limit = sp.has('limit') ? Number(sp.get('limit')) : 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) return bad('limit must be an integer from 1 to 500');
  const [span, bucket] = LOG_WINDOWS[window];
  const to = now,
    start = Math.floor(now / bucket) * bucket + bucket - span;
  const all = (mode === 'empty' ? [] : mode === 'hostile' ? hostile(now) : records(now)).filter((r) => r.ts >= start && r.ts <= to);
  const cutAt = mode === 'truncated' ? now - span * 0.4 : null;
  const read = cutAt == null ? all : all.filter((r) => r.ts >= cutAt);
  const rows = read.filter((r) => (!client || r.client === client) && (!purpose || r.purpose === purpose));
  const series = [];
  for (let ts = start; ts <= to; ts += bucket) {
    const b = rows.filter((r) => r.ts >= ts && r.ts < ts + bucket);
    const s = spread(b.map((r) => r.duration_ms));
    const tops = b.flatMap((r) => r.answers).map((a) => a.p_top).filter((p) => p != null); // prettier-ignore
    series.push({
      ts,
      count: b.length,
      errors: b.filter((r) => r.status >= 400).length,
      p50_ms: s?.p50 ?? null,
      p95_ms: s?.p95 ?? null,
      answers: tops.length,
      low: tops.filter((p) => p < LOW).length,
    });
  }
  const by_type = { choice: Array(BINS).fill(0), noul: Array(BINS).fill(0), score: Array(BINS).fill(0) };
  const qs = new Map();
  for (const r of rows)
    for (const a of r.answers) {
      if (a.p_top != null && by_type[a.type]) by_type[a.type][Math.min(BINS - 1, Math.floor(a.p_top * BINS))]++;
      const k = `${a.id}|${r.purpose}`;
      const q = qs.get(k) || { id: a.id, purpose: r.purpose, type: a.type, count: 0, sum: 0, n: 0, low: 0, picks: [] };
      q.count++;
      if (a.p_top != null) {
        q.sum += a.p_top;
        q.n++;
        if (a.p_top < LOW) q.low++;
      }
      if (a.picked != null) q.picks.push(a.picked);
      qs.set(k, q);
    }
  return {
    status: 200,
    body: {
      window,
      from: start,
      to,
      bucket_s: bucket,
      total: rows.length,
      errors: rows.filter((r) => r.status >= 400).length,
      truncated: cutAt != null,
      covered_from: cutAt == null ? null : (read.at(-1)?.ts ?? cutAt),
      skipped: mode === 'hostile' ? 3 : 0,
      clients: tally(read.map((r) => r.client)),
      purposes: tally(read.map((r) => r.purpose)),
      latency: spread(rows.map((r) => r.duration_ms)),
      engine: spread(rows.map((r) => r.engine_ms)),
      series,
      confidence: { bins: BINS, by_type },
      questions: [...qs.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, 40)
        .map((q) => ({ id: q.id, purpose: q.purpose, type: q.type, count: q.count, mean_p_top: q.n ? r6(q.sum / q.n) : null, low: q.low, picked: tally(q.picks).slice(0, 8) })),
      rows: rows.slice(0, limit),
    },
  };
}

export const decisionEvals = (mode = 'none') =>
  mode === 'some'
    ? {
        evals: [
          { id: 'tickets', title: 'Ticket routing (mock)', date: '2026-01-15', n: 400, layout: LAYOUTS[0], metrics: [{ name: 'accuracy', value: 0.912, unit: 'ratio' }, { name: 'median time', value: 18.4, unit: 'ms' }], note: 'Invented numbers for the mock server.' }, // prettier-ignore
          { id: 'screen', title: 'Injected instructions (mock)', date: '2026-01-15', n: 120, layout: LAYOUTS[1], metrics: [{ name: 'recall', value: 0.87, unit: 'ratio' }, { name: 'false alarms', value: 6, unit: '1' }], note: null }, // prettier-ignore
        ],
      }
    : { evals: [] };

const hashOf = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
};
/** `POST /systems/decision/decide`: {status, body}. The answers are a function of the request, so a repeat agrees; the throughput layout moves them a little. */
export function decide(body, state = 'up') {
  const bad = (message) => ({ status: 422, body: { error: { code: 'invalid_request', message } } });
  const b = body && typeof body === 'object' ? body : {};
  if (b.state == null || (typeof b.state === 'string' && !b.state.trim()) || !['string', 'object'].includes(typeof b.state)) return bad('state must be text, an object or a list');
  const qs = b.questions && typeof b.questions === 'object' && !Array.isArray(b.questions) ? Object.entries(b.questions) : [];
  if (!qs.length || qs.length > 64) return bad('questions must be an object with 1 to 64 entries');
  if (b.layout != null && !LAYOUTS.includes(b.layout)) return bad(`layout must be ${LAYOUTS.join(' or ')}`);
  if (b.purpose != null && !SLUG.test(b.purpose)) return bad('purpose must be a label');
  for (const [id, q] of qs) {
    if (!id || id.length > 80) return bad('a question id must be 1 to 80 printable characters');
    if (!['choice', 'noul', 'score'].includes(q?.type)) return bad(`question "${id}": type must be choice, noul or score`);
    if (q.type === 'choice' && Object.keys(q.criteria || {}).length < 2) return bad(`question "${id}": criteria must be an object of 2 to 256 options`);
    if (q.type === 'score' && (q.criteria || []).length < 2) return bad(`question "${id}": criteria must be a list of levels, lowest first`);
  }
  if (state !== 'up') return { status: 503, body: { error: { code: 'not_running', message: 'the decision model is not running' } } };
  const text = JSON.stringify(b.state);
  if (text.includes('fail-the-engine')) return { status: 502, body: { error: { code: 'decide_failed', message: 'HTTP 400: the input is longer than one read (mock)' } } };
  const shared = b.layout === LAYOUTS[1];
  const answers = {};
  for (const [id, q] of qs) {
    const names = q.type === 'noul' ? ['yes', 'no'] : q.type === 'score' ? q.criteria.map((_, i) => String(i)) : Object.keys(q.criteria);
    const u = rng(hashOf(`${text}|${id}|${JSON.stringify(q)}`));
    const w = names.map(() => Math.exp(u() * 5));
    if (shared) w.forEach((_, i) => (w[i] *= 0.6 + rng(hashOf(`${id}|${i}`))() * 0.9));
    const sum = w.reduce((a, v) => a + v, 0);
    const p = w.map((v) => v / sum);
    const probabilities = Object.fromEntries(names.map((n, i) => [n, p[i]]));
    const top = p.indexOf(Math.max(...p));
    const confidence = p[top];
    if (q.type === 'noul') answers[id] = { type: 'noul', noul: p[0], probabilities, confidence };
    else if (q.type === 'score') answers[id] = { type: 'score', score: p.reduce((a, v, i) => a + i * v, 0), legend: { ...q.criteria }, probabilities, confidence };
    else answers[id] = { type: 'choice', choice: names[top], probabilities, confidence };
  }
  const tokens = Math.round(text.length / 3.8) * (shared ? 1 : qs.length) + 80 * qs.length;
  const engine = 12 + tokens / 400 + qs.length * (shared ? 0.4 : 2);
  return {
    status: 200,
    body: {
      model: 'nemotron-3.5-decision-8b',
      answers,
      usage: { input_tokens: tokens, output_tokens: qs.length },
      trace_id: hex(rng(hashOf(text + (b.layout || ''))), 32),
      engine_ms: r6(engine),
      total_ms: r6(engine + 1.7),
    },
  };
}

// ------------------------------------------------------------------------------------------------ the generic parts: status, metrics, files, actions
export function decisionStatus(checked_at, mode = 'up') {
  const run = mode === 'up' || mode === 'loading';
  const c = (name, state, detail) => ({ kind: 'container', name, state, image: null, detail });
  return {
    system: 'decision',
    health: mode === 'up' ? 'up' : mode === 'loading' ? 'degraded' : 'down',
    version: null,
    summary: {
      up: 'answering on 127.0.0.1:8037 (mock)',
      loading: 'loading the weights (mock)',
      down: 'not running; the last decisions are still in the log (mock)',
      not_installed: 'decision-local is not on PATH (mock)',
    }[mode],
    endpoints: mode === 'up' ? [{ name: 'Decisions', url: 'http://127.0.0.1:8037/v1/systemone', role: 'api', auth: 'none' }] : [],
    components: [
      { kind: 'process', name: 'decision-local', state: mode === 'not_installed' ? 'absent' : 'running', image: null, detail: 'the lab launcher: checks the card, starts and stops the lane' },
      ...(mode === 'not_installed'
        ? []
        : [c('engine', run ? 'running' : 'absent', 'vLLM on an internal network'), c('recording gateway', run ? 'running' : 'absent', 'writes one metadata line and one trace per decision')]),
    ],
    problems:
      mode === 'up'
        ? []
        : mode === 'loading'
          ? [{ severity: 'info', code: 'decision.loading', message: 'The engine is loading; it answers in a minute or two. (mock)', fix: null }]
          : mode === 'down'
            ? [{ severity: 'info', code: 'decision.stopped', message: 'The decision model is not running. (mock)', fix: 'decision-local up ws' }]
            : [
                {
                  severity: 'error',
                  code: 'decision.not_installed',
                  message: "The lab launcher is not on the console's PATH. (mock)",
                  fix: 'ln -s <lab>/inference/vllm-nemotron-decision/decision.sh ~/.local/bin/decision-local',
                },
              ],
    checked_at,
  };
}
export function decisionPoints(mode, P, wob, ts) {
  const cards = [P('dec.card_free_mib', mode === 'up' ? 84210 : 96500, 'MiB', { card: 'ws' }), P('dec.card_free_mib', 92994, 'MiB', { card: 'maxq' })];
  if (mode !== 'up') return [P('dec.up', 0), ...cards];
  const n = 5200 + (ts % 100000) * 0.02;
  return [
    P('dec.up', 1),
    P('dec.in_flight', Math.max(0, Math.round(wob(1, 1.4)))),
    P('dec.requests_total', Math.round(n)),
    P('dec.errors_total', 41),
    ...Object.entries({ choice: 0.8, noul: 1.1, score: 0.3 }).map(([type, f]) => P('dec.answers_total', Math.round(n * f), '1', { type })),
    P('dec.input_tokens_total', Math.round(n * 700), 'tok'),
    P('dec.records_dropped_total', 0),
    ...cards,
  ];
}
const WHY = 'The lane is started and stopped with decision.sh, which checks the card first; a bare compose start skips those checks. These files change in git, not from the console. (mock)';
export const DECISION_SPECS = [
  ['compose', 'docker-compose.yml', 'yaml', 'The two containers: the engine on its internal network and the recording gateway in front of it.'],
  ['gateway', 'gateway/gateway.py', 'text', 'The recording gateway: what it forwards, what it writes down for every decision, and what it never writes down.'],
].map(([id, label, format, description]) => ({
  id,
  label,
  format,
  description,
  display_path: `inference/vllm-nemotron-decision/${label}`,
  editable: false,
  authoritative: false,
  validators: [],
  apply_effect: 'read-only: nothing to apply',
  why_readonly: WHY,
}));
export const DECISION_FILES = {
  'decision/compose': `# The decision lane (mock copy, trimmed). Read-only in the console.
name: ai-lab-decision
services:
  decision:
    image: python:3.13-slim
    container_name: ai-lab-decision-gw
    command: ["python", "-I", "/gateway/gateway.py"]
    environment:
      ENGINE: decision-engine:8000
      RECORD_DIR: /records
    read_only: true
    cap_drop: [ALL]
    ports:
      - "127.0.0.1:8037:8000"
    networks:
      decision-net: {}
  decision-engine:
    image: vllm/vllm-openai:nemotron-3.5-decision-8b
    command:
      - --max-model-len
      - "32768"
    environment:
      HF_HUB_OFFLINE: "1"
    networks:
      decision-net: {}
    restart: "no"
networks:
  decision-net:
    internal: true
`,
  'decision/gateway': '#!/usr/bin/env python3\n"""decision-gw (mock copy): forwards /v1/systemone and records metadata only."""\n',
};
const param = (key, label, type, o = {}) => ({ key, label, type, default: null, requires_restart: false, help: '', ...o });
export const DECISION_ACTIONS = [
  { id: 'up', label: 'Start the decision model', danger: 'disruptive', description: 'decision-local up, in the background: refuses when the card has too little free memory and never stops another engine.', params: [param('card', 'Card', 'enum', { choices: ['ws', 'maxq'], default: 'ws', help: 'Which card to use.' })] }, // prettier-ignore
  { id: 'down', label: 'Stop the decision model', danger: 'disruptive', description: 'Stops the engine and the gateway and frees the memory. The log stays.', params: [] },
  { id: 'probe', label: 'Probe', danger: 'safe', description: 'Three real decisions, one of each type, and the containment checks.', params: [] },
  { id: 'log', label: 'Show the engine log', danger: 'safe', description: "The newest lines of the engine's log.", params: [param('lines', 'Lines', 'int', { default: 80, min: 1, max: 500 })] },
  { id: 'last_start', label: 'Show the last start', danger: 'safe', description: 'The output of the last background start.', params: [] },
];
export const DECISION_ACTION_OUT = {
  'decision/up': "Starting on ws in the background. Watch the status, then 'Show the last start' and 'Probe'. (mock)",
  'decision/down': 'RESULT: DOWN (mock)',
  'decision/probe': 'RESULT: PROBE OK (mock)',
  'decision/log': 'INFO: Application startup complete. (mock)',
  'decision/last_start': 'RESULT: UP after 75s on ws (mock)',
};
