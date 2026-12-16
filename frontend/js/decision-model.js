// Pure shaping of the Nemotron Decision page (addendum 9.18): the decision log's answer as chart data, the Decide tab's form <-> request, an answer as rows of options, the comparison of two
// attention layouts, the curl text and the checks of the "Where to use it" file. No DOM, no i18n (problems are codes the view words). A figure that is missing is null and prints as an en dash,
// never 0; a part of the window the console did not read is null, not an empty bucket. Unit-tested in tests/decision-model.test.mjs.
const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const list = (v) => (Array.isArray(v) ? v : []);
const count = (v) => (isNum(v) && v > 0 ? v : 0);

export const LOG_WINDOWS = ['1h', '24h', '7d'];
/** The decision log has no 15-minute window: the generic page's shortest one reads the last hour. */
export const logWindow = (w) => (LOG_WINDOWS.includes(w) ? w : '1h');
export const TYPES = ['choice', 'noul', 'score'];
export const LOW = 0.7; // the backend's own line for "low" (contract 9.18)
export const BINS = 20;
export const LAYOUTS = ['state_sees_own_question', 'state_sees_no_questions'];
export const MAX_QUESTIONS = 64;
export const MAX_OPTIONS = 256;
export const MAX_ID = 80;
export const MAX_ROWS = 500;

/** A yes/no question's options are `yes` and `no`; an engine or an old record may name them `true` and `false`. Every other name is left alone. */
export const optionId = (type, name) => (type === 'noul' && (name === 'true' || name === 'false') ? (name === 'true' ? 'yes' : 'no') : String(name));

// ------------------------------------------------------------------------------------------------ the decision log

/** Whether a bucket lies wholly before the oldest decision that was read (`covered_from`, set only when the answer is truncated): it is "not read", not empty. */
const unread = (log, b) => isNum(log?.covered_from) && isNum(b.ts) && b.ts + (log.bucket_s || 0) <= log.covered_from;

/** Decisions per bucket as two stacked parts (answered, failed): {ts, bucketS, ok, errors, total, failed, any}. */
export function volume(log) {
  const s = list(log?.series);
  const ok = s.map((b) => (unread(log, b) ? null : Math.max(0, count(b.count) - count(b.errors))));
  const errors = s.map((b) => (unread(log, b) ? null : count(b.errors)));
  return { ts: s.map((b) => b.ts), bucketS: log?.bucket_s ?? 60, ok, errors, total: count(log?.total), failed: count(log?.errors), any: count(log?.total) > 0 };
}

/** The p50 and p95 of each bucket as line segments; a bucket with no decision ends a segment (a gap, not a line across it). Returns {p50: segments, p95: segments}. */
export function latencyLines(log) {
  const cut = (key) => {
    const out = [];
    let cur = [];
    for (const b of list(log?.series)) {
      if (isNum(b[key])) cur.push([b.ts, b[key], null]);
      else if (cur.length) {
        out.push(cur);
        cur = [];
      }
    }
    if (cur.length) out.push(cur);
    return out;
  };
  return { p50: cut('p50_ms'), p95: cut('p95_ms') };
}

/** The whole request next to the engine's part, per quantile of the window: [{q, whole, engine}]; [] when nothing was measured. Quantiles of two distributions: their difference is not the gateway's. */
export function quantiles(log) {
  if (!isObj(log?.latency) && !isObj(log?.engine)) return [];
  return ['p50', 'p95', 'p99', 'max'].map((q) => ({ q, whole: isNum(log.latency?.[q]) ? log.latency[q] : null, engine: isNum(log.engine?.[q]) ? log.engine[q] : null }));
}

/** The top-probability histogram: {bins, parts: [{type, counts}], total}. Every type always has its `bins` counts. */
export function confidence(log) {
  const bins = isNum(log?.confidence?.bins) && log.confidence.bins > 0 && log.confidence.bins <= 100 ? Math.round(log.confidence.bins) : BINS;
  const parts = TYPES.map((type) => ({ type, counts: Array.from({ length: bins }, (_, i) => count(list(log?.confidence?.by_type?.[type])[i])) }));
  return { bins, parts, total: parts.reduce((a, p) => a + p.counts.reduce((x, y) => x + y, 0), 0) };
}

/** Answers whose top probability is under `edge` bins of the histogram (edge = 14 of 20 is 0.70): {threshold, below, total, share|null, byType: [{type, below, total, share|null}]}. */
export function escalation(hist, edge) {
  const k = Math.max(0, Math.min(hist.bins, Math.round(edge)));
  const byType = hist.parts.map((p) => {
    const total = p.counts.reduce((a, b) => a + b, 0);
    const below = p.counts.slice(0, k).reduce((a, b) => a + b, 0);
    return { type: p.type, below, total, share: total ? below / total : null };
  });
  const total = byType.reduce((a, p) => a + p.total, 0);
  const below = byType.reduce((a, p) => a + p.below, 0);
  return { threshold: k / hist.bins, below, total, share: total ? below / total : null, byType };
}

/** "What is asked": one row per question id and purpose, the busiest first: {id, purpose, type, count, mean, lowShare, picks: [{name, count, share}], rest}. `rest` = answers whose pick is not listed. */
export function asked(log) {
  return list(log?.questions)
    .filter((q) => isObj(q) && q.id != null)
    .map((q) => {
      const n = count(q.count);
      const picks = list(q.picked)
        .filter((p) => isObj(p) && p.name != null && count(p.count))
        .map((p) => ({ name: optionId(q.type, p.name), count: p.count, share: n ? Math.min(1, p.count / n) : null }));
      const listed = picks.reduce((a, p) => a + p.count, 0);
      return {
        id: String(q.id),
        purpose: q.purpose ?? null,
        type: TYPES.includes(q.type) ? q.type : 'other',
        count: n,
        mean: isNum(q.mean_p_top) ? q.mean_p_top : null,
        lowShare: n && isNum(q.low) ? q.low / n : null,
        picks,
        rest: Math.max(0, n - listed),
      };
    })
    .sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : 1));
}

/** The share of the window's answers under LOW, from the buckets: {answers, low, share|null}. */
export function lowShare(log) {
  const s = list(log?.series);
  const answers = s.reduce((a, b) => a + count(b.answers), 0);
  const low = s.reduce((a, b) => a + count(b.low), 0);
  return { answers, low, share: answers ? low / answers : null };
}

/** The lowest top probability of a record's answers, or null. */
export function lowestTop(rec) {
  if (isNum(rec?.min_p_top)) return rec.min_p_top;
  const v = list(rec?.answers)
    .map((a) => a?.p_top)
    .filter(isNum);
  return v.length ? Math.min(...v) : null;
}
export const isError = (rec) => isNum(rec?.status) && rec.status >= 400;

/** The two filters the route does not have, applied to the rows that were read. Both on = either one is enough to look at (a failed request has no answer, so "and" would always be empty). */
export function filterRows(rows, { low = false, errors = false } = {}) {
  const r = list(rows).filter(isObj);
  if (!low && !errors) return r;
  return r.filter((x) => {
    const p = lowestTop(x);
    return (low && p != null && p < LOW) || (errors && isError(x));
  });
}

/** The record's time as bars: [{key: 'whole'|'engine'|'gateway', start, ms}] with start and ms in milliseconds of `total`. The log keeps durations, not when the engine's part began: it is drawn first. */
export function waterfall(rec) {
  const total = isNum(rec?.duration_ms) && rec.duration_ms >= 0 ? rec.duration_ms : null;
  if (total == null) return { total: null, bars: [] };
  const engine = isNum(rec.engine_ms) && rec.engine_ms >= 0 ? Math.min(rec.engine_ms, total) : null;
  const bars = [{ key: 'whole', start: 0, ms: total }];
  if (engine != null) bars.push({ key: 'engine', start: 0, ms: engine }, { key: 'gateway', start: engine, ms: Math.max(0, total - engine) });
  return { total, bars };
}

/** A record's answer as the same rows the Decide tab draws: options (the recorded ones, at most 8) with their probability. `hidden` = options that were not recorded. */
export function recordedAnswer(a) {
  const options = list(a?.top)
    .filter((o) => Array.isArray(o) && isNum(o[1]))
    .map(([name, p]) => ({ name: optionId(a.type, name), p }));
  return {
    id: String(a?.id ?? ''),
    type: TYPES.includes(a?.type) ? a.type : 'other',
    picked: a?.picked == null ? null : optionId(a.type, a.picked),
    value: isNum(a?.value) ? a.value : null,
    pTop: isNum(a?.p_top) ? a.p_top : null,
    margin: isNum(a?.margin) ? a.margin : null,
    confidence: isNum(a?.confidence) ? a.confidence : null,
    options,
    hidden: Math.max(0, count(a?.options) - options.length),
  };
}

// ------------------------------------------------------------------------------------------------ Decide: form <-> request

export const emptyQuestion = (type = 'noul', id = 'question') => ({
  id,
  type,
  instructions: '',
  options: [
    { name: '', desc: '' },
    { name: '', desc: '' },
  ],
  levels: ['', '', ''],
  yes: '',
  no: '',
});
export const emptyDraft = () => ({ stateMode: 'text', state: '', layout: LAYOUTS[0], questions: [emptyQuestion('noul', 'question_1')] });

/** The first free `question_N`. */
export function freeId(questions) {
  const used = new Set(questions.map((q) => q.id));
  let n = questions.length + 1;
  while (used.has(`question_${n}`)) n++;
  return `question_${n}`;
}

/** JSON text -> {value} or {error: the parser's message}. */
export function parseJson(text) {
  try {
    return { value: JSON.parse(text) };
  } catch (e) {
    return { error: String(e?.message || 'invalid JSON') };
  }
}

/** One form question as the API's question object (an empty description is null: the option's name then speaks for itself). */
function questionBody(q) {
  const out = { type: q.type };
  const ins = q.instructions.trim();
  if (ins) out.instructions = ins;
  if (q.type === 'choice') out.criteria = Object.fromEntries(q.options.filter((o) => o.name.trim()).map((o) => [o.name.trim(), o.desc.trim() || null]));
  else if (q.type === 'score') out.criteria = q.levels.map((l) => l.trim()).filter(Boolean);
  else if (q.yes.trim() || q.no.trim()) {
    out.criteria = {};
    if (q.yes.trim()) out.criteria.true = q.yes.trim();
    if (q.no.trim()) out.criteria.false = q.no.trim();
  }
  return out;
}

/**
 * The form as {request: {state, questions}, problems}. A problem is {code, id?, ...}; problems the request object cannot show (two questions with one id, two options with one name, a blank id)
 * are found here, the rest by requestProblems.
 */
export function draftRequest(draft) {
  const problems = [];
  let state = draft.state;
  if (draft.stateMode === 'json') {
    const p = draft.state.trim() ? parseJson(draft.state) : { value: '' };
    if (p.error) problems.push({ code: 'state_json', detail: p.error });
    state = p.error ? '' : p.value;
  }
  const questions = {};
  for (const q of draft.questions) {
    const id = q.id.trim();
    if (!id) problems.push({ code: 'id_blank' });
    else if (Object.hasOwn(questions, id)) problems.push({ code: 'id_twice', id });
    if (q.type === 'choice') {
      const names = q.options.map((o) => o.name.trim()).filter(Boolean);
      const twice = names.find((n, i) => names.indexOf(n) !== i);
      if (twice) problems.push({ code: 'option_twice', id, name: twice });
    }
    if (id) Object.defineProperty(questions, id, { value: questionBody(q), enumerable: true, configurable: true, writable: true });
  }
  const request = { state, questions };
  return { request, problems: [...problems, ...requestProblems(request).filter((p) => !(p.code === 'state_empty' && problems.some((x) => x.code === 'state_json')))] };
}

/** What the engine or the backend would refuse in a request object: [{code, id?}]. Not a full validator: the server decides. */
export function requestProblems(req) {
  const out = [];
  if (!isObj(req)) return [{ code: 'not_object' }];
  const st = req.state;
  if (st == null || (typeof st === 'string' && !st.trim())) out.push({ code: 'state_empty' });
  else if (typeof st !== 'string' && typeof st !== 'object') out.push({ code: 'state_type' });
  if (req.layout != null && !LAYOUTS.includes(req.layout)) out.push({ code: 'layout' });
  for (const k of Object.keys(req)) if (!['state', 'questions', 'layout'].includes(k)) out.push({ code: 'unknown_field', name: k.slice(0, 40) });
  const qs = isObj(req.questions) ? Object.entries(req.questions) : [];
  if (!qs.length) out.push({ code: 'no_questions' });
  if (qs.length > MAX_QUESTIONS) out.push({ code: 'too_many_questions' });
  for (const [id, q] of qs) {
    if (!id.trim() || [...id].length > MAX_ID) out.push({ code: 'id_length', id: id.slice(0, MAX_ID) });
    if (!isObj(q) || !TYPES.includes(q.type)) {
      out.push({ code: 'type', id });
      continue;
    }
    if (q.type === 'choice') {
      const n = isObj(q.criteria) ? Object.keys(q.criteria).length : 0;
      if (n < 2) out.push({ code: 'few_options', id });
      if (n > MAX_OPTIONS) out.push({ code: 'many_options', id });
    } else if (q.type === 'score') {
      const n = list(q.criteria).length;
      if (n < 2) out.push({ code: 'few_levels', id });
      if (n > MAX_OPTIONS) out.push({ code: 'many_options', id });
    } else if (!(typeof q.instructions === 'string' && q.instructions.trim()) && !(isObj(q.criteria) && Object.keys(q.criteria).length)) out.push({ code: 'nothing_asked', id });
  }
  return out;
}

const text = (v) => (v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v));
/** A request object (a preset, or the JSON view) as a form draft. Anything the form cannot hold is dropped, so the caller checks requestProblems first. */
export function requestDraft(req, layout = req?.layout) {
  const st = req?.state;
  const questions = Object.entries(isObj(req?.questions) ? req.questions : {}).map(([id, q]) => {
    const type = TYPES.includes(q?.type) ? q.type : 'noul';
    const d = { ...emptyQuestion(type, id), instructions: text(q?.instructions) };
    if (type === 'choice' && isObj(q?.criteria)) d.options = Object.entries(q.criteria).map(([name, desc]) => ({ name, desc: text(desc) }));
    else if (type === 'score' && Array.isArray(q?.criteria)) d.levels = q.criteria.map(text);
    else if (type === 'noul' && isObj(q?.criteria)) {
      d.yes = text(q.criteria.true);
      d.no = text(q.criteria.false);
    }
    return d;
  });
  return {
    stateMode: st != null && typeof st !== 'string' ? 'json' : 'text',
    state: st == null ? '' : typeof st === 'string' ? st : JSON.stringify(st, null, 2),
    layout: LAYOUTS.includes(layout) ? layout : LAYOUTS[0],
    questions: questions.length ? questions : [emptyQuestion('noul', 'question_1')],
  };
}

// ------------------------------------------------------------------------------------------------ answers

/**
 * One engine answer as rows: {id, type, picked, value, pTop, confidence, options: [{name, p, level?}]}, the most probable option first (a score's levels stay in their order). The type comes from the
 * question that was asked, else from the answer's own key. `level` is a score level's wording (from the question's criteria, else the answer's legend).
 */
export function answerView(id, a, question) {
  const ans = isObj(a) ? a : {};
  const type = TYPES.includes(question?.type) ? question.type : 'noul' in ans ? 'noul' : 'choice' in ans ? 'choice' : 'score' in ans ? 'score' : 'other';
  let options = Object.entries(isObj(ans.probabilities) ? ans.probabilities : {})
    .filter(([, p]) => isNum(p))
    .map(([name, p]) => ({ name: optionId(type, name), p }));
  const yes = isNum(ans.noul) ? ans.noul : null;
  if (type === 'noul' && !options.length && yes != null)
    options = [
      { name: 'yes', p: yes },
      { name: 'no', p: 1 - yes },
    ];
  // the legend is an object keyed by level index; a list reads the same way
  const levels = Array.isArray(question?.criteria) ? question.criteria : typeof ans.legend === 'object' && ans.legend ? ans.legend : {};
  if (type === 'score') options = options.sort((x, y) => Number(x.name) - Number(y.name)).map((o) => ({ ...o, level: levels[o.name] == null ? null : text(levels[o.name]) }));
  else options.sort((x, y) => y.p - x.p);
  const best = options.reduce((m, o) => (m == null || o.p > m.p ? o : m), null);
  const picked = type === 'choice' && ans.choice != null ? String(ans.choice) : type === 'noul' && yes != null ? (yes >= 0.5 ? 'yes' : 'no') : (best?.name ?? null);
  return {
    id,
    type,
    picked,
    value: type === 'noul' ? yes : type === 'score' && isNum(ans.score) ? ans.score : null,
    pTop: best?.p ?? null,
    confidence: isNum(ans.confidence) ? ans.confidence : null,
    options,
  };
}

/** Every answer of a Decide reply, in the order the questions were asked (an answer to no known question comes last). */
export function answers(reply, questions) {
  const got = isObj(reply?.answers) ? reply.answers : {};
  const asked_ = Object.keys(isObj(questions) ? questions : {}).filter((id) => Object.hasOwn(got, id));
  const extra = Object.keys(got).filter((id) => !asked_.includes(id));
  return [...asked_, ...extra].map((id) => answerView(id, got[id], questions?.[id]));
}

/**
 * Two replies to one request, question by question: {id, a, b, verdict: 'same'|'shift'|'differs'|'missing', shift}. `shift` is the largest change of any option's probability (0..1); under
 * `still` it counts as the same. 'differs' = another option is the most probable.
 */
export function compareAnswers(a, b, still = 0.01) {
  const byId = new Map(b.map((x) => [x.id, x]));
  const ids = [...a.map((x) => x.id), ...b.filter((x) => !a.some((y) => y.id === x.id)).map((x) => x.id)];
  return ids.map((id) => {
    const x = a.find((y) => y.id === id) ?? null,
      y = byId.get(id) ?? null;
    if (!x || !y) return { id, a: x, b: y, verdict: 'missing', shift: null };
    const p = (v, n) => v.options.find((o) => o.name === n)?.p;
    const deltas = [...new Set([...x.options, ...y.options].map((o) => o.name))].map((n) => [p(x, n), p(y, n)]).filter(([u, v]) => isNum(u) && isNum(v));
    const shift = deltas.length ? Math.max(...deltas.map(([u, v]) => Math.abs(u - v))) : null;
    return { id, a: x, b: y, shift, verdict: x.picked !== y.picked ? 'differs' : shift != null && shift >= still ? 'shift' : 'same' };
  });
}

// ------------------------------------------------------------------------------------------------ curl and the suggestions file

/** A string inside single quotes for a POSIX shell. */
export const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** The same request as a command line to the recording gateway. Labels are header slugs; the layout travels as read_kwargs. */
export function curlText({ url, model, request, layout, client = 'my-agent', purpose }) {
  const body = { ...(model ? { model } : {}), state: request.state, questions: request.questions, ...(layout && layout !== LAYOUTS[0] ? { read_kwargs: { decision_attention_layout: layout } } : {}) };
  return [
    `curl -sS ${shellQuote(url)}`,
    `-H 'Content-Type: application/json'`,
    `-H ${shellQuote(`X-Decision-Client: ${client}`)}`,
    ...(purpose ? [`-H ${shellQuote(`X-Decision-Purpose: ${purpose}`)}`] : []),
    `-d ${shellQuote(JSON.stringify(body, null, 2))}`,
  ].join(' \\\n  ');
}

const USE_KEYS = ['id', 'title', 'place', 'route', 'ready', 'needs', 'question', 'why', 'how', 'snippet', 'watch', 'layout', 'request'];
export const READY = ['now', 'change'];
const SLUG = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/** Problems with the suggestions file, for the tests: shape, slugs, known routes, a preset the Decide tab accepts, no address but loopback. */
export function usesProblems(doc, routes) {
  const out = [];
  const str = (v) => typeof v === 'string' && v.trim().length > 0;
  if (!str(doc?.api?.url) || !str(doc?.api?.model)) out.push('api: url and model are required');
  const uses = list(doc?.uses);
  if (!uses.length) out.push('uses: empty');
  const seen = new Set();
  uses.forEach((u, i) => {
    const w = u?.id || `uses[${i}]`;
    if (!SLUG.test(u?.id ?? '')) out.push(`${w}: id is not a slug`);
    if (seen.has(u.id)) out.push(`${w}: duplicate id`);
    seen.add(u.id);
    for (const k of Object.keys(u)) if (!USE_KEYS.includes(k)) out.push(`${w}: unknown key ${k}`);
    for (const k of ['title', 'place', 'question', 'why', 'watch']) if (!str(u[k])) out.push(`${w}: ${k} missing`);
    if (!list(u.how).length || !u.how.every(str)) out.push(`${w}: how missing`);
    if (!READY.includes(u.ready)) out.push(`${w}: ready must be one of ${READY.join(', ')}`);
    if (u.ready === 'change' && !str(u.needs)) out.push(`${w}: say what it needs`);
    if (u.route && !routes.includes(u.route)) out.push(`${w}: unknown route ${u.route}`);
    if (u.layout && !LAYOUTS.includes(u.layout)) out.push(`${w}: unknown layout`);
    for (const p of requestProblems(u.request)) out.push(`${w}: request ${p.code} ${p.id ?? ''}`.trim());
    for (const s of [u.title, u.place, u.question, u.why, u.watch, u.needs, ...list(u.how)].filter(str)) if ((s.match(/`/g) || []).length % 2) out.push(`${w}: unbalanced backtick`);
  });
  // loopback, and the reserved .test names a synthetic example may hold
  if (/https?:\/\/(?!(127\.0\.0\.1|localhost)[:/]|[a-z.]+\.test\/)/.test(JSON.stringify(doc ?? {}))) out.push('external URL');
  return out;
}
