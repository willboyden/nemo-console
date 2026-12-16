// The Nemotron Decision Status additions (addendum 9.18), all from ONE decision-log request under the page's window picker: decisions and failures over time, the latency of the whole request over time
// beside the engine's part of it, how sure the answers were (by question type) and what is asked. The log outlives the engine, so these cards show while the model is stopped too.
import { h } from '../dom.js';
import { t } from '../i18n.js';
import { describeError } from '../errors.js';
import { fmtInt, fmtMs } from '../format.js';
import { stat, btn } from '../components/ui.js';
import { liveLoad } from '../rt/live.js';
import { stackCard } from '../charts/stack-card.js';
import { linesCard } from '../charts/lines-card.js';
import { hbarChart } from '../charts/bar-charts.js';
import { swap, liveTable, labelledBar, legendList, windowPhrase } from '../charts/parts.js';
import { svg, titled } from '../viz/svg.js';
import { logWindow, volume, latencyLines, quantiles, confidence, asked, lowShare, LOW } from '../decision-model.js';
import { pct, typeBadge, optionName, chartHost, confidenceChart, confidenceLegend, logNotes } from './parts.js';

const PICK_CLS = ['bf1', 'bf2', 'bf3', 'bf4', 'bf5', 'bf6'];
const frame = (title, hint, body, { wide = true } = {}) =>
  h(
    'section',
    { class: `card chart-card rt-chart${wide ? ' wide' : ''}`, 'aria-label': title },
    h('header', { class: 'card-head' }, h('h3', title)),
    h('div', { class: 'card-body' }, h('p', { class: 'hint' }, hint), body),
  );

/** The picks of one question as a thin stacked bar with its shares in words. */
function pickMix(q) {
  if (!q.picks.length) return h('span', { class: 'muted' }, '–');
  const total = q.picks.reduce((a, p) => a + p.count, 0) + q.rest;
  const W = 160;
  let x = 0;
  const words = q.picks.slice(0, 3).map((p) => `${optionName(q.type, p.name)} ${pct(p.count / total)}`);
  const more = q.picks.length - 3 + (q.rest ? 1 : 0);
  const label = t('decv.mix_alt', { id: q.id, mix: q.picks.map((p) => `${optionName(q.type, p.name)} ${pct(p.count / total)}`).join(', ') });
  const bar = svg(
    'svg',
    { class: 'dec-mix', viewBox: `0 0 ${W} 10`, role: 'img', 'aria-label': label, preserveAspectRatio: 'none' },
    q.picks.map((p, i) => {
      const w = (p.count / total) * W;
      const r = titled(
        svg('rect', { class: i < 6 ? PICK_CLS[i] : 'dec-mix-rest', x: x.toFixed(1), y: 0, width: Math.max(0.5, w - 1).toFixed(1), height: 10 }),
        `${optionName(q.type, p.name)}: ${fmtInt(p.count)}`,
      );
      x += w;
      return r;
    }),
    q.rest ? titled(svg('rect', { class: 'dec-mix-rest', x: x.toFixed(1), y: 0, width: Math.max(0.5, (q.rest / total) * W - 1).toFixed(1), height: 10 }), t('decv.mix_rest', { count: q.rest })) : null,
  );
  return h(
    'div',
    { class: 'dec-mix-cell' },
    bar,
    h('span', { class: 'small dec-mix-words' }, words.join(' · '), more > 0 ? h('span', { class: 'muted' }, ` · ${t('decv.mix_more', { count: more })}`) : null),
  );
}

const ASKED_FIRST = 10;

/** The question table: the most frequent ones, the rest behind a button whose state outlives the 10 s refresh (`view`). */
function askedTable(all, view, redraw) {
  const rows = view.all ? all : all.slice(0, ASKED_FIRST);
  if (!rows.length) return h('p', { class: 'chart-empty muted', role: 'note' }, t('decv.asked_none'));
  return h(
    'div',
    { class: 'stack-v tight' },
    h(
      'div',
      { class: 'tablewrap' },
      h(
        'table',
        { class: 'compact dec-asked', 'aria-label': t('decv.asked_title') },
        h(
          'thead',
          h(
            'tr',
            ['col_question', 'col_type', 'col_count', 'col_mean', 'col_low', 'col_picked'].map((k) => h('th', { scope: 'col', class: ['col_count'].includes(k) ? 'al-right' : '' }, t(`decv.${k}`))),
          ),
        ),
        h(
          'tbody',
          rows.map((q) =>
            h(
              'tr',
              h('td', h('strong', { class: 'dec-id' }, q.id), q.purpose ? h('div', { class: 'muted small' }, q.purpose) : null),
              h('td', typeBadge(q.type)),
              h('td', { class: 'num al-right' }, fmtInt(q.count)),
              h('td', h('div', { class: 'dec-barcell' }, labelledBar(q.mean, 1, t('decv.mean_bar', { id: q.id, p: pct(q.mean) })), h('span', { class: 'num' }, pct(q.mean)))),
              h('td', h('div', { class: 'dec-barcell' }, labelledBar(q.lowShare, 1, t('decv.low_bar', { id: q.id, p: pct(q.lowShare) }), 'bf3'), h('span', { class: 'num' }, pct(q.lowShare)))),
              h('td', pickMix(q)),
            ),
          ),
        ),
      ),
    ),
    all.length > ASKED_FIRST
      ? h(
          'div',
          btn(view.all ? t('decv.asked_less') : t('decv.asked_all', { count: all.length }), {
            size: 'sm',
            onClick: () => {
              view.all = !view.all;
              redraw();
            },
          }),
        )
      : null,
  );
}

/** `desc.extras(scope, shared)` of the Decision page: returns {el}. */
export function decisionCards(scope, shared) {
  const win = () => logWindow(shared.win());
  let log = null;
  const notes = h('div', { class: 'stack-v tight' });
  const stats = h('div', { class: 'stats' });
  const vol = stackCard(scope, {
    title: t('decv.vol_title'),
    hint: t('decv.vol_hint'),
    parts: [
      { key: 'ok', name: t('decv.vol_ok'), cls: 'bf1' },
      { key: 'errors', name: t('decv.vol_errors'), cls: 'bf-bad' },
    ],
    valueFmt: fmtInt,
    emptyText: t('decv.none_short'),
    wide: true,
  });
  const lat = linesCard(scope, { title: t('decv.lat_title'), hint: t('decv.lat_hint'), win, wide: true, panels: [{ id: 'lat', yFmt: fmtMs, valueFmt: fmtMs }] });
  const shareChart = chartHost(
    scope,
    (width) => {
      const rows = quantiles(log);
      return hbarChart({
        width,
        ariaLabel: t('decv.share_alt'),
        axisFmt: fmtMs,
        labelW: 52,
        domain: rows.length ? { min: 0, max: Math.max(...rows.flatMap((r) => [r.whole ?? 0, r.engine ?? 0]), 1) } : null,
        rows: rows.map((r) => ({
          id: r.q,
          label: t(`decv.q_${r.q}`),
          bars: [
            { key: 'whole', value: r.whole, cls: 'bf1', text: t('decv.share_whole', { q: t(`decv.q_${r.q}`), v: fmtMs(r.whole) }), valueText: fmtMs(r.whole) },
            { key: 'engine', value: r.engine, cls: 'bf3', text: t('decv.share_engine', { q: t(`decv.q_${r.q}`), v: fmtMs(r.engine) }), valueText: fmtMs(r.engine) },
          ],
        })),
      });
    },
    t('decv.none_short'),
  );
  const shareCard = frame(
    t('decv.share_title'),
    t('decv.share_hint'),
    [
      shareChart.el,
      legendList([
        { cls: 'bf1', label: t('decv.whole') },
        { cls: 'bf3', label: t('decv.engine') },
      ]),
    ],
    { wide: false },
  );
  const histChart = chartHost(
    scope,
    (width) => {
      const c = confidence(log);
      return confidenceChart(c, { width, threshold: LOW, ariaLabel: t('decv.hist_alt', { count: c.total }) });
    },
    t('decv.none_short'),
  );
  const histTable = liveTable(null, [t('decv.hist_x'), t('decv.type_choice'), t('decv.type_noul'), t('decv.type_score')]);
  const histCard = frame(t('decv.hist_title'), t('decv.hist_hint'), [histChart.el, confidenceLegend(confidence(null)), histTable.el], { wide: false });
  const askedHost = h('div');
  const askedView = { all: false };
  const drawAsked = () => swap(askedHost, askedTable(asked(log), askedView, drawAsked));
  const askedCard = frame(t('decv.asked_title'), t('decv.asked_hint'), askedHost);

  function render() {
    const v = volume(log);
    const low = lowShare(log);
    swap(
      notes,
      shared.win() === '15m' ? h('p', { class: 'note info', role: 'status' }, t('decv.win_15m')) : null,
      v.any ? null : h('p', { class: 'note info', role: 'status' }, t('decv.none', { window: windowPhrase(win()) })),
      logNotes(log),
    );
    swap(
      stats,
      stat(t('decv.st_decisions'), fmtInt(v.total), t(`window.${win()}`)),
      stat(t('decv.st_errors'), fmtInt(v.failed), v.total ? t('decv.st_share', { p: pct(v.failed / v.total) }) : null),
      stat(t('decv.st_p50'), fmtMs(log?.latency?.p50), log?.latency ? t('decv.st_p95', { v: fmtMs(log.latency.p95) }) : null),
      stat(t('decv.st_low'), pct(low.share), low.answers ? t('decv.st_low_sub', { low: fmtInt(low.low), answers: fmtInt(low.answers) }) : null),
    );
    vol.update({
      rows: v.any ? [{ id: 'all', label: t('decv.vol_window'), values: { ok: v.total - v.failed, errors: v.failed }, totalText: fmtInt(v.total) }] : [],
      time: v.any
        ? [
            {
              label: '',
              ts: v.ts,
              bucketS: v.bucketS,
              series: [
                { key: 'ok', values: v.ok },
                { key: 'errors', values: v.errors },
              ],
            },
          ]
        : [],
    });
    const l = latencyLines(log);
    lat.update({
      from: log.from,
      to: log.to,
      panels: [
        {
          lines: [
            { name: t('decv.q_p50'), segments: l.p50 },
            { name: t('decv.q_p95'), segments: l.p95, idx: 2 },
          ],
        },
      ],
    });
    shareChart.redraw();
    histChart.redraw();
    const c = confidence(log);
    histTable.set(c.parts[0].counts.map((_, i) => [`${pct(i / c.bins)} – ${pct((i + 1) / c.bins)}`, ...c.parts.map((p) => fmtInt(p.counts[i]))]));
    drawAsked();
  }

  const live = liveLoad(scope, {
    load: (signal) => scope.api.decisionLog({ window: win(), limit: 1 }, { signal }),
    onData: (d, { changed }) => {
      log = d;
      if (changed) render();
    },
    onError: (e) => swap(notes, h('p', { class: 'note warn', role: 'status' }, describeError(e))),
    ms: 10000,
  });
  shared.onWindow(() => {
    live.forget();
    live.refresh();
  });
  live.refresh();
  const el = h('div', { class: 'stack-v dec-viz' }, notes, stats, vol.el, lat.el, h('div', { class: 'grid two' }, shareCard, histCard), askedCard);
  return { el };
}
