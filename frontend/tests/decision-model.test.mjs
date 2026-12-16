// The Nemotron Decision page (addendum 9.18): the decision log as chart data, the Decide form as a request and back, answers and their comparison, the curl text, the suggestions file, and the mock's routes.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as m from '../js/decision-model.js';
import { stackedHistLayout } from '../js/viz/stacked-hist.js';
import { ROUTES } from '../js/routes.js';
import { server } from '../dev/mock-server.mjs';

const read = (f) => JSON.parse(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
const en = read('i18n/en.json');
const bins = (o) => Array.from({ length: 20 }, (_, i) => o[i] ?? 0);

test('volume: failures are taken out of the count, and buckets before covered_from are not read (null), not zero', () => {
  const log = { bucket_s: 60, total: 9, errors: 2, covered_from: 130, series: [{ ts: 0, count: 0, errors: 0 }, { ts: 60, count: 0, errors: 0 }, { ts: 120, count: 4, errors: 1 }, { ts: 180, count: 5, errors: 1 }] }; // prettier-ignore
  const v = m.volume(log);
  assert.deepEqual(v.ok, [null, null, 3, 4], 'the bucket covered_from falls into was read in part and keeps its count');
  assert.deepEqual(v.errors, [null, null, 1, 1]);
  assert.deepEqual([v.total, v.failed, v.any], [9, 2, true]);
  assert.deepEqual(m.volume({ ...log, covered_from: null }).ok, [0, 0, 3, 4]);
  assert.deepEqual(m.volume(null), { ts: [], bucketS: 60, ok: [], errors: [], total: 0, failed: 0, any: false });
});

test('latency: a bucket without decisions is a gap; quantiles keep a missing engine figure null', () => {
  const l = m.latencyLines({ series: [{ ts: 0, p50_ms: 10, p95_ms: 20 }, { ts: 1, p50_ms: null, p95_ms: null }, { ts: 2, p50_ms: 12, p95_ms: 30 }] }); // prettier-ignore
  assert.deepEqual(l.p50, [[[0, 10, null]], [[2, 12, null]]]);
  assert.equal(l.p95.length, 2);
  assert.deepEqual(m.quantiles({ latency: { p50: 15, p95: 20, p99: 30, max: 31 }, engine: null })[0], { q: 'p50', whole: 15, engine: null });
  assert.deepEqual(m.quantiles({ latency: null, engine: null }), []);
});

test('escalation: exact at the bins, split by type, null share without answers', () => {
  const c = m.confidence({ confidence: { bins: 20, by_type: { choice: bins({ 8: 2, 14: 3, 19: 5 }), noul: bins({ 10: 1, 19: 9 }) } } });
  assert.equal(c.total, 20);
  const e = m.escalation(c, 14);
  assert.deepEqual([e.threshold, e.below, e.total, e.share], [0.7, 3, 20, 0.15], 'bin 14 holds 0.70 and is not below it');
  assert.deepEqual(e.byType[0], { type: 'choice', below: 2, total: 10, share: 0.2 });
  assert.equal(e.byType[2].share, null);
  assert.equal(m.escalation(c, 20).share, 1);
  assert.equal(m.escalation(c, -3).below, 0);
  assert.equal(m.escalation(m.confidence(null), 14).share, null);
  assert.equal(m.confidence({ confidence: { bins: 1e9 } }).bins, 20, 'a silly bin count is refused');
});

test('asked: busiest first, the unlisted picks are the rest, no mean stays null', () => {
  const [a, b] = m.asked({ questions: [{ id: 'x', purpose: 'p', type: 'choice', count: 2, mean_p_top: null, low: 0, picked: [] }, { id: 'y', type: 'new', count: 10, mean_p_top: 0.8, low: 4, picked: [{ name: 'a', count: 6 }, { name: 'b', count: 1 }] }, null] }); // prettier-ignore
  assert.deepEqual([a.id, a.type, a.rest, a.lowShare, a.picks[0].share], ['y', 'other', 3, 0.4, 0.6]);
  assert.deepEqual([b.mean, b.rest], [null, 2]);
});

test('rows: low or failed, the lowest probability with and without the record total', () => {
  const rows = [{ trace_id: 'a', status: 200, min_p_top: 0.9 }, { trace_id: 'b', status: 200, answers: [{ p_top: 0.95 }, { p_top: 0.6 }] }, { trace_id: 'c', status: 502, answers: [] }]; // prettier-ignore
  const ids = (f) => m.filterRows(rows, f).map((r) => r.trace_id);
  assert.deepEqual([ids({}), ids({ low: true }), ids({ errors: true }), ids({ low: true, errors: true })], [['a', 'b', 'c'], ['b'], ['c'], ['b', 'c']]);
  assert.equal(m.lowestTop(rows[2]), null);
});

test('waterfall: the gateway is the remainder; a missing engine time draws the whole only; an engine time above the whole is cut', () => {
  assert.deepEqual(m.waterfall({ duration_ms: 20, engine_ms: 18 }).bars, [{ key: 'whole', start: 0, ms: 20 }, { key: 'engine', start: 0, ms: 18 }, { key: 'gateway', start: 18, ms: 2 }]); // prettier-ignore
  assert.equal(m.waterfall({ duration_ms: 20 }).bars.length, 1);
  assert.equal(m.waterfall({ duration_ms: 20, engine_ms: 21 }).bars[2].ms, 0);
  assert.equal(m.waterfall({}).total, null);
});

test('the form becomes the request of the API and comes back unchanged', () => {
  const d = {
    stateMode: 'json',
    state: '{"a": 1}',
    layout: m.LAYOUTS[0],
    questions: [
      { ...m.emptyQuestion('choice', 'team'), instructions: ' Which? ', options: [{ name: 'billing', desc: 'Money' }, { name: 'ops', desc: '' }, { name: ' ', desc: 'dropped' }] }, // prettier-ignore
      { ...m.emptyQuestion('noul', 'urgent'), instructions: 'Today?', yes: 'Before midnight' },
      { ...m.emptyQuestion('score', 'sev'), levels: ['low', '', 'high'] },
    ],
  };
  const { request, problems } = m.draftRequest(d);
  assert.deepEqual(problems, []);
  assert.deepEqual(request, {
    state: { a: 1 },
    questions: {
      team: { type: 'choice', instructions: 'Which?', criteria: { billing: 'Money', ops: null } },
      urgent: { type: 'noul', instructions: 'Today?', criteria: { true: 'Before midnight' } },
      sev: { type: 'score', criteria: ['low', 'high'] },
    },
  });
  const back = m.requestDraft(request, m.LAYOUTS[1]);
  assert.equal(back.layout, m.LAYOUTS[1]);
  assert.deepEqual(m.draftRequest(back).request, request);
});

test('the form names what is wrong: bad JSON once, duplicate and blank ids, missing options, nothing asked', () => {
  const codes = (d) => m.draftRequest({ ...m.emptyDraft(), ...d }).problems.map((p) => p.code);
  assert.deepEqual(codes({}), ['state_empty', 'nothing_asked']);
  assert.deepEqual(codes({ stateMode: 'json', state: '{' }), ['state_json', 'nothing_asked']);
  assert.deepEqual(codes({ stateMode: 'json', state: '3', questions: [{ ...m.emptyQuestion(), instructions: 'x' }] }), ['state_type']);
  const q = { ...m.emptyQuestion('noul', 'a'), instructions: 'x' };
  assert.deepEqual(codes({ state: 's', questions: [q, { ...q }] }), ['id_twice']);
  assert.deepEqual(codes({ state: 's', questions: [{ ...q, id: ' ' }] }), ['id_blank', 'no_questions']);
  assert.deepEqual(codes({ state: 's', questions: [{ ...m.emptyQuestion('choice', 'c'), options: [{ name: 'x', desc: '' }, { name: 'x', desc: '' }] }] }), ['option_twice', 'few_options']); // prettier-ignore
  assert.deepEqual(codes({ state: 's', questions: [{ ...q, id: '__proto__' }] }), [], 'an id is only a name');
  assert.deepEqual(
    m.requestProblems({ state: 's', questions: { a: { type: 'essay' } }, extra: 1 }).map((p) => p.code),
    ['unknown_field', 'type'],
  );
  for (const src of [m.draftRequest, m.requestProblems]) for (const [, code] of String(src).matchAll(/code: '(\w+)'/g)) assert.ok(`decv.p_${code}` in en, `decv.p_${code}`);
  assert.equal(m.freeId([{ id: 'question_2' }]), 'question_3');
});

test('answers: the three shapes, a yes/no without probabilities, levels worded, the question order kept', () => {
  const qs = { sev: { type: 'score', criteria: ['none', 'some', 'all'] }, urgent: { type: 'noul' }, team: { type: 'choice' } };
  const r = { answers: { team: { choice: 'ops', probabilities: { billing: 0.1, ops: 0.9 }, confidence: 0.8 }, urgent: { noul: 0.2 }, sev: { score: 1.9, probabilities: { 2: 0.9, 0: 0.02, 1: 0.08 } }, extra: {} } }; // prettier-ignore
  const a = m.answers(r, qs);
  assert.deepEqual(
    a.map((x) => x.id),
    ['sev', 'urgent', 'team', 'extra'],
  );
  assert.deepEqual([a[0].picked, a[0].value, a[0].options.map((o) => o.level)], ['2', 1.9, ['none', 'some', 'all']]);
  assert.deepEqual([a[1].picked, a[1].pTop, a[1].value], ['no', 0.8, 0.2]);
  assert.deepEqual([a[2].picked, a[2].pTop, a[2].options[0].name], ['ops', 0.9, 'ops']);
  assert.deepEqual([a[3].picked, a[3].pTop, a[3].options], [null, null, []]);
});

test('answers as the engine really sends them: yes/no names, a legend keyed by level, confidence equal to the top', () => {
  const r = {
    usage: { input_tokens: 453, output_tokens: 3 },
    answers: {
      urgent: { type: 'noul', noul: 0.9974, probabilities: { yes: 0.9974, no: 0.0026 }, confidence: 0.9974 },
      severity: { type: 'score', score: 1.9972, legend: { 0: 'No impact', 1: 'Some', 2: 'All' }, probabilities: { 0: 0.0009, 1: 0.001, 2: 0.9981 }, confidence: 0.9981 },
    },
  };
  const [u, s] = m.answers(r, null);
  assert.deepEqual([u.type, u.picked, u.pTop, u.options.map((o) => o.name)], ['noul', 'yes', 0.9974, ['yes', 'no']]);
  assert.deepEqual([s.picked, s.options.map((o) => o.level)], ['2', ['No impact', 'Some', 'All']]);
  assert.equal(m.answerView('s', { score: 0, legend: ['low', 'high'], probabilities: { 0: 1, 1: 0 } }).options[1].level, 'high', 'a list works too');
  assert.equal(m.recordedAnswer({ type: 'noul', picked: 'true', top: [['true', 0.9]] }).options[0].name, 'yes', 'the older names read the same');
  assert.equal(m.recordedAnswer({ type: 'choice', picked: 'true', top: [['true', 0.9]] }).picked, 'true', "a choice's own option keeps its name");
});

test('compare: same, shifted, different and missing', () => {
  const mk = (id, p) => m.answerView(id, { noul: p }, { type: 'noul' });
  const c = m.compareAnswers([mk('a', 0.9), mk('b', 0.9), mk('c', 0.6), mk('d', 0.5)], [mk('a', 0.903), mk('b', 0.8), mk('c', 0.4), mk('e', 0.5)]);
  assert.deepEqual(
    c.map((x) => x.verdict),
    ['same', 'shift', 'differs', 'missing', 'missing'],
  );
  assert.ok(Math.abs(c[1].shift - 0.1) < 1e-9);
});

test('curl: the shell gives back exactly the request, quotes and line breaks included', () => {
  const request = { state: 'it\'s `x` $HOME\n"two"', questions: { q: { type: 'noul', instructions: "isn't it?" } } };
  const cmd = m.curlText({ url: 'http://127.0.0.1:1/v1/systemone', model: 'mm', request, layout: m.LAYOUTS[1], purpose: 'try-it' });
  const out = execFileSync('sh', ['-c', cmd.replace(/^curl/, 'printf "%s\\0"')], { encoding: 'utf8' }).split('\0');
  assert.deepEqual(JSON.parse(out[out.indexOf('-d') + 1]), { model: 'mm', ...request, read_kwargs: { decision_attention_layout: m.LAYOUTS[1] } });
  assert.ok(out.includes('X-Decision-Purpose: try-it'));
  assert.doesNotMatch(m.curlText({ url: 'u', request, layout: m.LAYOUTS[0] }), /read_kwargs|"model"/);
});

test('the suggestions file: ten places, valid presets that survive the form, nothing but loopback addresses', () => {
  const doc = read('i18n/decision-uses.en.json');
  assert.deepEqual(
    m.usesProblems(
      doc,
      ROUTES.map((r) => r.path),
    ),
    [],
  );
  assert.equal(doc.uses.length, 10);
  for (const u of doc.uses) assert.deepEqual(m.draftRequest(m.requestDraft(u.request, u.layout)), { request: u.request, problems: [] }, u.id);
  const bad = m.usesProblems({ uses: [{ id: 'A b', ready: 'change', how: [], route: '/x', request: {}, why: 'a `b', see: 'http://example.org' }] }, ['/y']);
  for (const want of ['api:', 'not a slug', 'unknown key see', 'title missing', 'how missing', 'say what it needs', 'unknown route', 'request state_empty', 'unbalanced backtick', 'external URL'])
    assert.ok(
      bad.some((p) => p.includes(want)),
      want,
    );
});

test('the histogram layout stacks the parts, leaves out empty bins and places the threshold', () => {
  const g = stackedHistLayout({ parts: [{ counts: bins({ 19: 4 }) }, { counts: bins({ 19: 2, 10: 1 }) }], bins: 20, width: 440, height: 200, threshold: 0.5 });
  assert.equal(g.rects.length, 3);
  const [a, b] = g.rects.filter((r) => r.i === 19);
  assert.ok(Math.abs(b.y + b.h - a.y) < 0.2, 'the second part sits on the first');
  assert.equal(g.cut, (g.plot.x0 + g.plot.x1) / 2);
  assert.equal(stackedHistLayout({ parts: [{ counts: bins({}) }], bins: 20, width: 300, height: 100 }).empty, true);
});

// ------------------------------------------------------------------------------------------------ the mock against the contract
let base;
before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => ((base = `http://127.0.0.1:${server.address().port}`), r()))));
after(() => {
  server.closeAllConnections?.();
  server.close();
});
const H = { 'X-Console': '1', 'Content-Type': 'application/json' };
const get = async (p) => {
  const r = await fetch(`${base}/api/v1/systems/${p}`);
  return [r.status, await r.json()];
};
const dev = (q) => fetch(`${base}/__dev/${q}`, { headers: H });

test('mock: the decision log has the documented shape in every window, and its parts agree', async () => {
  for (const [w, bucket, n] of [
    ['1h', 60, 60],
    ['24h', 900, 96],
    ['7d', 7200, 84],
  ]) {
    // prettier-ignore
    const [st, a] = await get(`decision/decision-log?window=${w}&limit=500`);
    assert.equal(st, 200);
    assert.deepEqual(Object.keys(a).sort(), ['bucket_s', 'clients', 'confidence', 'covered_from', 'engine', 'errors', 'from', 'latency', 'purposes', 'questions', 'rows', 'series', 'skipped', 'to', 'total', 'truncated', 'window']); // prettier-ignore
    assert.deepEqual([a.bucket_s, a.series.length, a.covered_from], [bucket, n, null]);
    assert.equal(
      a.series.reduce((s, b) => s + b.count, 0),
      a.total,
    );
    assert.equal(
      m.confidence(a).total,
      a.series.reduce((s, b) => s + b.answers, 0),
    );
    assert.ok(a.rows.every((r, i) => !i || a.rows[i - 1].ts >= r.ts) && a.rows.every((r) => /^[0-9a-f]{32}$/.test(r.trace_id)));
  }
  const [, one] = await get('decision/decision-log?client=web-reader&limit=3');
  assert.ok(one.rows.length === 3 && one.rows.every((r) => r.client === 'web-reader') && one.clients.length > 1, 'the facets stay whole');
  for (const q of ['window=15m', 'limit=0', 'limit=501', 'client=No%20Slug']) assert.equal((await get(`decision/decision-log?${q}`))[0], 422, q);
  for (const r of ['decision-log', 'decision-evals']) assert.equal((await get(`flare/${r}`))[0], 404);
});

test('mock: empty, truncated and failing logs; evaluations; decide for an admin only', async () => {
  await dev('decision?log=empty');
  const [, e] = await get('decision/decision-log');
  assert.deepEqual([e.total, e.latency, e.rows], [0, null, []]);
  await dev('decision?log=truncated');
  const [, tr] = await get('decision/decision-log');
  assert.ok(tr.truncated && tr.covered_from > tr.from && m.volume(tr).ok[0] === null && m.volume(tr).ok.at(-1) !== null);
  await dev('decision?log=error');
  assert.equal((await get('decision/decision-log'))[0], 500);
  await dev('decision?log=ok&evals=some');
  assert.equal((await get('decision/decision-evals'))[1].evals.length, 2);
  await dev('decision?evals=none');
  const body = JSON.stringify({ state: 'x', questions: { a: { type: 'noul', instructions: 'ok?' } }, layout: m.LAYOUTS[0], purpose: 'test' });
  const post = (b = body) => fetch(`${base}/api/v1/systems/decision/decide`, { method: 'POST', headers: H, body: b });
  const r = await (await post()).json();
  assert.ok(typeof r.answers.a.noul === 'number' && r.total_ms >= r.engine_ms && /^[0-9a-f]{32}$/.test(r.trace_id));
  assert.equal((await post('{"state":"x","questions":{}}')).status, 422);
  await dev('decision?state=down');
  assert.equal((await post()).status, 503);
  await dev('decision?state=up');
  await dev('role?set=viewer');
  assert.equal((await post()).status, 403);
  assert.equal((await get('decision/decision-log'))[0], 200);
  await dev('role?set=admin');
});

test('every id-built message of the page exists', () => {
  const keys = [
    ...[...m.TYPES, 'other'].map((x) => `type_${x}`),
    ...['p50', 'p95', 'p99', 'max'].map((x) => `q_${x}`),
    ...m.LAYOUTS.flatMap((x) => [`layout_${x}`, `layout_short_${x}`]),
    ...['same', 'shift', 'differs', 'missing'].map((x) => `v_${x}`),
    ...['whole', 'engine', 'gateway'].map((x) => `wf_${x}`),
    ...['question', 'why', 'how', 'watch', 'snippet'].map((x) => `use_${x}`),
    ...m.READY.flatMap((x) => [`ready_${x}`, `group_${x}`]),
    ...['text', 'json'].map((x) => `mode_${x}`),
    ...['form', 'json'].map((x) => `view_${x}`),
    ...['question', 'type', 'count', 'mean', 'low', 'picked', 'time', 'client', 'status', 'latency', 'answers', 'lowest', 'tokens'].map((x) => `col_${x}`),
    ...['what', 'n', 'metrics', 'layout', 'date'].map((x) => `ev_${x}`),
  ];
  for (const k of keys) assert.ok(`decv.${k}` in en, k);
  for (const k of Object.keys(en)) if (/^decv\..*_one$/.test(k)) assert.ok(k.replace(/_one$/, '_other') in en, k);
});
