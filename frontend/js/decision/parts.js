// Pieces the Nemotron Decision tabs share (addendum 9.18): a chart host that redraws at its real width, the stacked histogram of top probabilities, the probability bars of one answer, the trace id
// with its copy buttons, and the notes about what the window does not show. Every bar has its figure in text beside it; everything from the server goes in as text. Words: i18n keys `decv.*`.
import { h } from '../dom.js';
import { t } from '../i18n.js';
import { fmtInt } from '../format.js';
import { badge } from '../components/ui.js';
import { copyBtn } from '../rt/ui.js';
import { svg, titled } from '../viz/svg.js';
import { fmtStamp } from '../viz/fmt.js';
import { stackedHistLayout } from '../viz/stacked-hist.js';
import { legendList, chartEmpty, clip, labelledBar } from '../charts/parts.js';

export const TYPE_CLS = { choice: 'bf1', noul: 'bf2', score: 'bf4', other: 'bf6' };
/** A probability as text: whole percent in the middle, one decimal near the ends, and never a rounded-up 100%. */
export function pct(p) {
  if (typeof p !== 'number' || !Number.isFinite(p)) return '–';
  const v = p * 100;
  if (v > 0 && v < 0.1) return '<0.1%';
  if (v > 99.9 && v < 100) return '>99.9%';
  return `${v < 10 || v > 90 ? +v.toFixed(1) : v.toFixed(0)}%`;
}
export const typeName = (type) => t(`decv.type_${type}`);
export const typeBadge = (type) => badge(typeName(type), 'muted');
/** An option's shown name: a yes/no question's options (named by the model's optionId) read as Yes and No. */
export const optionName = (type, name) => (type === 'noul' && name === 'yes' ? t('decv.yes') : type === 'noul' && name === 'no' ? t('decv.no') : String(name));

/** A host that draws build(width) and draws it again when its width changes; `redraw()` after new data. Null from build = the empty note. */
export function chartHost(scope, build, emptyText) {
  const host = h('div', { class: 'chart-wrap-lg' });
  let last = 0;
  const redraw = () => host.replaceChildren(build(Math.max(260, Math.round(host.clientWidth || 560))) ?? chartEmpty(emptyText));
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      const w = Math.round(host.clientWidth);
      if (w < 80 || Math.abs(w - last) < 6) return;
      last = w;
      redraw();
    });
    ro.observe(host);
    scope.own(() => ro.disconnect());
  }
  return { el: host, redraw };
}

/** The histogram of every answer's top probability, stacked by question type; `threshold` draws a line and shades what lies below it. */
export function confidenceChart(hist, { width, threshold = null, height = 210, ariaLabel }) {
  const g = stackedHistLayout({ parts: hist.parts, bins: hist.bins, width, height, threshold });
  if (g.empty) return null;
  const at = (v) => pct(v);
  const nodes = [];
  if (g.cut != null) nodes.push(svg('rect', { class: 'dec-below', x: g.plot.x0, y: g.plot.y1, width: Math.max(0, g.cut - g.plot.x0), height: g.plot.h }));
  for (const tk of g.yTicks)
    nodes.push(svg('line', { class: 'gl', x1: g.plot.x0, x2: g.plot.x1, y1: tk.y, y2: tk.y }), svg('text', { class: 'tick', x: g.plot.x0 - 6, y: tk.y + 4, 'text-anchor': 'end' }, fmtInt(tk.v)));
  for (const r of g.rects) {
    const part = hist.parts[r.pi];
    const label = t('decv.hist_bin', { lo: at(r.i / hist.bins), hi: at((r.i + 1) / hist.bins), type: typeName(part.type), count: r.v });
    nodes.push(titled(svg('rect', { class: `${TYPE_CLS[part.type]} dec-hist`, x: r.x, y: r.y, width: r.w, height: r.h, role: 'img', 'aria-label': label }), label));
  }
  if (g.cut != null) {
    const right = g.cut < g.plot.x0 + g.plot.w * 0.75;
    nodes.push(
      svg('line', { class: 'dec-cut', x1: g.cut, x2: g.cut, y1: g.plot.y1, y2: g.plot.y0 }),
      svg('text', { class: 'tick dec-cut-label', x: g.cut + (right ? 5 : -5), y: g.plot.y1 + 10, 'text-anchor': right ? 'start' : 'end' }, at(threshold)),
    );
  }
  g.xTicks.forEach((tk, i) => nodes.push(svg('text', { class: 'tick', x: tk.x, y: height - 18, 'text-anchor': i === 0 ? 'start' : i === g.xTicks.length - 1 ? 'end' : 'middle' }, at(tk.v))));
  nodes.push(svg('text', { class: 'axis-title', x: (g.plot.x0 + g.plot.x1) / 2, y: height - 3, 'text-anchor': 'middle' }, t('decv.hist_x')));
  return svg('svg', { class: 'chart rtchart dec-histchart', viewBox: `0 0 ${width} ${height}`, role: 'group', 'aria-label': ariaLabel }, svg('title', ariaLabel), ...nodes);
}
export const confidenceLegend = (hist) => legendList(hist.parts.map((p) => ({ cls: TYPE_CLS[p.type], label: typeName(p.type) })));

const SHOWN = 12;
/**
 * The options of one answer as bars, the picked one marked with a tick as well as its weight. `v` = a model view ({type, picked, options: [{name, p, level?}], hidden?}).
 * More than twelve options: the first twelve, the rest behind a disclosure.
 */
export function optionBars(v) {
  if (!v.options.length) return h('p', { class: 'muted small' }, t('decv.no_options'));
  const row = (o) => {
    const on = o.name === v.picked;
    const name = optionName(v.type, o.name);
    return h(
      'li',
      { class: `dec-opt${on ? ' on' : ''}` },
      h(
        'span',
        { class: 'dec-opt-name', title: o.level ? `${name}: ${o.level}` : name },
        h('span', { class: 'dec-tick', 'aria-hidden': 'true' }, on ? '✓' : ''),
        o.level ? `${name} · ${clip(o.level, 90)}` : name,
      ),
      labelledBar(o.p, 1, t('decv.option_bar', { name, p: pct(o.p) }), on ? 'bf1' : 'dec-rest'),
      h('span', { class: 'num dec-opt-p' }, pct(o.p)),
    );
  };
  const first = v.options.slice(0, SHOWN),
    more = v.options.slice(SHOWN);
  return h(
    'div',
    { class: 'stack-v tight' },
    h('ul', { class: 'dec-opts', 'aria-label': t('decv.options_of', { id: v.id }) }, first.map(row)),
    more.length ? h('details', h('summary', t('decv.more_options', { count: more.length })), h('ul', { class: 'dec-opts' }, more.map(row))) : null,
    v.hidden ? h('p', { class: 'muted small' }, t('decv.options_unrecorded', { count: v.hidden })) : null,
  );
}

/** What was picked, as a short line: "billing · 93%", "Yes · 97%", "level 1.96 (nearest: 2) · 88%". */
export function pickedText(v) {
  if (v.picked == null) return '–';
  if (v.type === 'score' && v.value != null) return t('decv.picked_score', { value: v.value.toFixed(2), level: v.picked, p: pct(v.pTop) });
  return t('decv.picked', { name: optionName(v.type, v.picked), p: pct(v.pTop) });
}

/** The trace id, copyable, with the TraceQL line that finds it in Tempo. */
export function traceIdBlock(id) {
  const ql = `{ trace:id = "${id}" }`;
  return h(
    'div',
    { class: 'stack-v tight dec-trace-id' },
    h('div', { class: 'row gap wrap' }, h('span', { class: 'fix-label' }, t('decv.trace_id')), h('code', id), copyBtn(id, t('decv.copy_trace_id'))),
    h('div', { class: 'row gap wrap' }, h('span', { class: 'fix-label' }, t('decv.traceql')), h('code', ql), copyBtn(ql, t('decv.copy_traceql'))),
  );
}

/** What the answer leaves out, in words: a window larger than one read, unreadable records. */
export function logNotes(log) {
  return [
    log?.truncated ? h('p', { class: 'note warn', role: 'status' }, log.covered_from != null ? t('decv.truncated_from', { when: `${fmtStamp(log.covered_from)} UTC` }) : t('decv.truncated')) : null,
    log?.skipped ? h('p', { class: 'note info', role: 'status' }, t('decv.skipped', { count: log.skipped })) : null,
  ];
}
