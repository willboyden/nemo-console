// The Nemotron Decision page's Traces tab (addendum 9.18): the recent decisions with their filters in the URL hash, one decision's time and answers, and the escalation explorer (how many answers a
// confidence floor would hand on). The log holds no state and no instructions, and the tab says so. The route filters by client and purpose; "low confidence" and "errors" are applied here, to the rows that were
// read (the newest 500 of the window), and the tab says that too.
import { h } from '../dom.js';
import { t } from '../i18n.js';
import { describeError } from '../errors.js';
import { fmtInt, fmtMs } from '../format.js';
import { badge, btn, card, emptyBox, kv, select, skeleton } from '../components/ui.js';
import { liveLoad } from '../rt/live.js';
import { createHashState } from '../charts/hash-state.js';
import { segPicker } from '../charts/controls.js';
import { swap, clip, labelledBar, windowPhrase } from '../charts/parts.js';
import { fmtStamp } from '../viz/fmt.js';
import { svg, titled } from '../viz/svg.js';
import { LOG_WINDOWS, LOW, MAX_ROWS, confidence, escalation, filterRows, isError, lowestTop, recordedAnswer, waterfall } from '../decision-model.js';
import { pct, typeName, typeBadge, chartHost, confidenceChart, confidenceLegend, logNotes, optionBars, pickedText, traceIdBlock } from './parts.js';

const KEYS = ['window', 'client', 'purpose', 'low', 'err', 'trace', 'floor'];
const DEFAULT_WINDOW = '24h';
const DEFAULT_FLOOR = Math.round(LOW * 20); // in bins of the histogram (5 points each)

const statusBadge = (r) => (isError(r) ? badge(`✕ HTTP ${r.status}`, 'bad') : badge(`✓ ${t('decv.ok')}`, 'ok'));
const label = (v) => (v == null || v === 'unlabelled' ? h('span', { class: 'muted' }, t('decv.unlabelled')) : String(v));

export function tracesTab(scope, ctx) {
  const hash = createHashState({ path: 'decision', tab: 'traces', initial: ctx?.initial !== false, keys: KEYS });
  const win = () => (LOG_WINDOWS.includes(hash.get('window')) ? hash.get('window') : DEFAULT_WINDOW);
  const floor = () => {
    const n = Math.round(Number(hash.get('floor')));
    return hash.has('floor') && Number.isFinite(n) ? Math.min(20, Math.max(0, n)) : DEFAULT_FLOOR;
  };
  let log = null;

  // ---------------------------------------------------------------- filters
  const winPick = segPicker({
    values: LOG_WINDOWS,
    current: win,
    labelOf: (v) => t(`window.${v}`),
    label: t('routing.window'),
    onPick: (v) => {
      hash.set({ window: v === DEFAULT_WINDOW ? null : v });
      winPick.redraw();
      reload();
    },
  });
  const facet = (key, text) => {
    const sel = select([{ value: '', label: t('decv.all') }], '', (v) => {
      hash.set({ [key]: v });
      reload();
    });
    sel.id = `dec-${key}`;
    const el = h('div', { class: 'field filter' }, h('label', { for: sel.id }, text), sel);
    return {
      el,
      fill(items) {
        const cur = hash.get(key);
        const opts = [{ value: '', label: t('decv.all') }, ...(items || []).map((i) => ({ value: String(i.name), label: `${i.name} (${fmtInt(i.count)})` }))];
        if (cur && !opts.some((o) => o.value === cur)) opts.push({ value: cur, label: cur });
        swap(
          sel,
          opts.map((o) => h('option', { value: o.value }, o.label)),
        );
        sel.value = cur;
      },
    };
  };
  const client = facet('client', t('decv.client'));
  const purpose = facet('purpose', t('decv.purpose'));
  const toggle = (key, text) => {
    const box = h('input', { type: 'checkbox', checked: hash.get(key) === '1' });
    box.addEventListener('change', () => {
      hash.set({ [key]: box.checked ? '1' : null });
      renderList();
    });
    return { box, el: h('label', { class: 'check' }, box, h('span', text)) };
  };
  const low = toggle('low', t('decv.only_low', { p: pct(LOW) }));
  const err = toggle('err', t('decv.only_errors'));
  const reset = btn(t('decv.clear_filters'), {
    size: 'sm',
    icon: 'close',
    onClick: () => {
      hash.set({ client: null, purpose: null, low: null, err: null });
      low.box.checked = err.box.checked = false;
      reload();
    },
  });

  // ---------------------------------------------------------------- the escalation explorer
  const slider = h('input', { type: 'range', min: 0, max: 20, step: 1, id: 'dec-floor', value: String(floor()) });
  const floorText = h('output', { for: 'dec-floor', class: 'num' });
  const escText = h('p', { class: 'dec-esc-text', role: 'status', 'aria-live': 'polite' });
  const escTable = h('div');
  const escChart = chartHost(
    scope,
    (width) => {
      const c = confidence(log);
      const e = escalation(c, floor());
      return confidenceChart(c, { width, threshold: e.threshold, ariaLabel: t('decv.esc_alt', { p: pct(e.threshold), below: e.below, total: e.total }) });
    },
    t('decv.none_short'),
  );
  function renderEsc() {
    const e = escalation(confidence(log), floor());
    floorText.textContent = pct(e.threshold);
    slider.setAttribute('aria-valuetext', pct(e.threshold));
    escText.textContent = e.total ? t('decv.esc_text', { p: pct(e.threshold), share: pct(e.share), below: fmtInt(e.below), total: fmtInt(e.total) }) : t('decv.esc_none');
    escChart.redraw();
    swap(
      escTable,
      e.total
        ? h(
            'ul',
            { class: 'dec-esc-types' },
            e.byType
              .filter((p) => p.total)
              .map((p) =>
                h(
                  'li',
                  h('span', typeName(p.type)),
                  labelledBar(p.share, 1, t('decv.esc_type', { type: typeName(p.type), below: fmtInt(p.below), total: fmtInt(p.total) }), 'bf3'),
                  h('span', { class: 'num' }, t('decv.esc_of', { share: pct(p.share), below: fmtInt(p.below), total: fmtInt(p.total) })),
                ),
              ),
          )
        : null,
    );
  }
  slider.addEventListener('input', () => {
    hash.set({ floor: Number(slider.value) === DEFAULT_FLOOR ? null : slider.value });
    renderEsc();
  });
  const escCard = h(
    'section',
    { class: 'card chart-card rt-chart wide dec-esc', 'aria-label': t('decv.esc_title') },
    h('header', { class: 'card-head' }, h('h3', t('decv.esc_title'))),
    h(
      'div',
      { class: 'card-body' },
      h('p', { class: 'hint' }, t('decv.esc_hint')),
      h('div', { class: 'dec-floor' }, h('label', { for: 'dec-floor' }, t('decv.esc_floor')), slider, floorText),
      escText,
      escChart.el,
      confidenceLegend(confidence(null)),
      escTable,
      h('p', { class: 'muted small' }, t('decv.esc_note')),
    ),
  );

  // ---------------------------------------------------------------- one decision
  const detailHost = h('div', { class: 'dec-detail', tabindex: '-1' });
  function timeChart(r) {
    const w = waterfall(r);
    if (w.total == null) return h('p', { class: 'muted' }, t('decv.no_time'));
    const host = chartHost(
      scope,
      (width) => {
        const lw = width < 420 ? 112 : 150,
          tail = 70,
          plot = Math.max(60, width - lw - tail),
          row = 26;
        const max = w.total || 1;
        const cls = { whole: 'bf1', engine: 'bf3', gateway: 'bf6' };
        const nodes = w.bars.flatMap((b, i) => {
          const y = 4 + i * row;
          const text = t('decv.wf_bar', { name: t(`decv.wf_${b.key}`), v: fmtMs(b.ms) });
          const x = lw + (b.start / max) * plot,
            len = Math.max(1.5, (b.ms / max) * plot);
          return [
            svg('text', { class: 'tick', x: lw - 8, y: y + 16, 'text-anchor': 'end' }, t(`decv.wf_${b.key}`)),
            titled(svg('rect', { class: `${cls[b.key]} dec-wf`, x: x.toFixed(1), y: y + 4, width: len.toFixed(1), height: row - 10, rx: 2, role: 'img', 'aria-label': text }), text),
            svg('text', { class: 'tick val', x: (x + len + 6).toFixed(1), y: y + 16 }, fmtMs(b.ms)),
          ];
        });
        const alt = t('decv.wf_alt', { v: fmtMs(w.total) });
        return svg('svg', { class: 'chart rtchart dec-wfchart', viewBox: `0 0 ${width} ${w.bars.length * row + 8}`, role: 'group', 'aria-label': alt }, svg('title', alt), ...nodes);
      },
      t('decv.no_time'),
    );
    host.redraw();
    return h('div', { class: 'stack-v tight' }, host.el, h('p', { class: 'muted small' }, t('decv.wf_note')));
  }
  let drawn = null;
  function renderDetail(focus = false) {
    const id = hash.get('trace');
    if (!id) {
      drawn = null;
      swap(detailHost);
      return;
    }
    const r = log?.rows?.find((x) => x.trace_id === id) ?? null;
    if (!r && drawn === id) return; // it was shown and has scrolled out of the rows that are read: keep what is on the screen
    if (r && drawn === id && !focus) return;
    drawn = r ? id : null;
    const close = btn(t('common.close'), {
      size: 'sm',
      icon: 'close',
      onClick: () => {
        hash.set({ trace: null });
        renderDetail();
        renderList();
      },
    });
    if (!r) {
      swap(detailHost, log ? card(t('decv.detail'), emptyBox(t('decv.trace_gone'), t('decv.trace_gone_hint')), close) : null);
      return;
    }
    const answered = (r.answers || []).map(recordedAnswer);
    swap(
      detailHost,
      card(
        t('decv.detail'),
        h(
          'div',
          { class: 'stack-v' },
          h('div', { class: 'row gap wrap' }, statusBadge(r), h('span', { class: 'num' }, `${fmtStamp(r.ts)} UTC`)),
          timeChart(r),
          h(
            'dl',
            { class: 'facts' },
            kv(t('decv.client'), label(r.client)),
            kv(t('decv.purpose'), label(r.purpose)),
            kv(t('decv.state_size'), t(r.state_kind === 'json' ? 'decv.state_json_size' : 'decv.state_text_size', { n: fmtInt(r.state_chars) })),
            kv(t('decv.col_tokens'), fmtInt(r.input_tokens)),
            kv(t('decv.layout'), t(`decv.layout_short_${r.layout}`) === `decv.layout_short_${r.layout}` ? String(r.layout ?? '–') : t(`decv.layout_short_${r.layout}`)),
            kv(t('decv.model'), r.model ?? '–'),
          ),
          traceIdBlock(r.trace_id),
          answered.length
            ? h(
                'div',
                { class: 'dec-answers' },
                answered.map((v) =>
                  h(
                    'section',
                    { class: 'dec-answer', 'aria-label': t('decv.answer_to', { id: v.id }) },
                    h('header', { class: 'row gap wrap between' }, h('h3', { class: 'dec-id' }, v.id), typeBadge(v.type)),
                    h('p', { class: 'dec-picked' }, pickedText(v)),
                    optionBars(v),
                    v.margin == null ? null : h('p', { class: 'muted small' }, t('decv.margin', { points: (v.margin * 100).toFixed(1) })),
                  ),
                ),
              )
            : h('p', { class: 'muted' }, t('decv.no_answers')),
          r.questions > answered.length && answered.length ? h('p', { class: 'muted small' }, t('decv.answers_unrecorded', { shown: answered.length, total: r.questions })) : null,
        ),
        close,
      ),
    );
    if (focus) {
      detailHost.focus({ preventScroll: true });
      detailHost.scrollIntoView({ block: 'start', behavior: 'auto' });
    }
  }

  // ---------------------------------------------------------------- the list
  const notes = h('div', { class: 'stack-v tight' });
  const countText = h('p', { class: 'muted small', role: 'status' });
  const listHost = h('div', skeleton(4));
  let limit = 20;
  function renderList() {
    if (!log) return;
    const f = { low: hash.get('low') === '1', errors: hash.get('err') === '1' };
    const all = log.rows || [];
    const rows = filterRows(all, f);
    const filtered = f.low || f.errors;
    countText.textContent = t(filtered ? 'decv.list_count_filtered' : 'decv.list_count', {
      shown: fmtInt(Math.min(limit, rows.length)),
      match: fmtInt(rows.length),
      read: fmtInt(all.length),
      total: fmtInt(log.total),
    });
    reset.hidden = !(filtered || hash.get('client') || hash.get('purpose'));
    if (!rows.length) {
      swap(listHost, emptyBox(t(all.length ? 'decv.no_match' : 'decv.none_short'), all.length ? t('decv.no_match_hint') : t('decv.none', { window: windowPhrase(win()) })));
      return;
    }
    const maxMs = Math.max(1, ...rows.slice(0, limit).map((r) => r.duration_ms ?? 0));
    const sel = hash.get('trace');
    const open = (id) => {
      hash.set({ trace: id });
      drawn = null;
      renderDetail(true);
      renderList();
    };
    const summary = (r) => {
      const a = (r.answers || []).map(recordedAnswer);
      if (!a.length) return h('span', { class: 'muted' }, '–');
      return h(
        'span',
        { class: 'dec-sum' },
        a.slice(0, 2).map((v) => h('span', h('span', { class: 'muted' }, `${clip(v.id, 28)}: `), clip(pickedText(v), 48))),
        a.length > 2 ? h('span', { class: 'muted' }, t('decv.more_answers', { count: a.length - 2 })) : null,
      );
    };
    swap(
      listHost,
      h(
        'div',
        { class: 'tablewrap' },
        h(
          'table',
          { class: 'compact trace-table dec-list', 'aria-label': t('decv.list_title') },
          h(
            'thead',
            h(
              'tr',
              ['col_time', 'col_client', 'col_status', 'col_latency', 'col_answers', 'col_lowest'].map((k) => h('th', { scope: 'col' }, t(`decv.${k}`))),
            ),
          ),
          h(
            'tbody',
            rows.slice(0, limit).map((r) => {
              const p = lowestTop(r);
              const tr = h(
                'tr',
                { class: `trace-row${isError(r) ? ' err' : ''}${r.trace_id === sel ? ' sel' : ''}` },
                h(
                  'td',
                  { class: 'nowrap' },
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'linkish num',
                      'aria-pressed': String(r.trace_id === sel),
                      'aria-label': t('decv.open_decision', { when: `${fmtStamp(r.ts)} UTC` }),
                      onClick: (e) => (e.stopPropagation(), open(r.trace_id)),
                    },
                    fmtStamp(r.ts),
                  ),
                ),
                h('td', h('div', label(r.client)), h('div', { class: 'small' }, label(r.purpose))),
                h('td', statusBadge(r)),
                h('td', h('div', { class: 'num' }, fmtMs(r.duration_ms)), labelledBar(r.duration_ms, maxMs, t('decv.wf_bar', { name: t('decv.whole'), v: fmtMs(r.duration_ms) }))),
                h('td', summary(r)),
                h('td', p == null ? h('span', { class: 'muted' }, '–') : badge(p < LOW ? `! ${pct(p)}` : pct(p), p < LOW ? 'warn' : 'muted')),
              );
              tr.addEventListener('click', () => open(r.trace_id));
              return tr;
            }),
          ),
        ),
      ),
      rows.length > limit
        ? h(
            'div',
            { class: 'dec-more' },
            btn(t('decv.show_more'), {
              size: 'sm',
              onClick: () => {
                limit += 50;
                renderList();
              },
            }),
          )
        : null,
    );
  }

  const live = liveLoad(scope, {
    load: (signal) => scope.api.decisionLog({ window: win(), client: hash.get('client'), purpose: hash.get('purpose'), limit: MAX_ROWS }, { signal }),
    onData: (d, { changed }) => {
      log = d;
      if (!changed) return;
      client.fill(d.clients);
      purpose.fill(d.purposes);
      swap(notes, logNotes(d));
      renderEsc();
      renderDetail();
      renderList();
    },
    onError: (e) => {
      swap(notes, h('p', { class: 'note warn', role: 'status' }, describeError(e)));
      if (!log) swap(listHost);
    },
    ms: 10000,
  });
  function reload() {
    limit = 20;
    live.forget();
    live.refresh();
  }
  live.refresh();

  return h(
    'div',
    { class: 'stack-v dec-traces' },
    h('p', { class: 'note info' }, t('decv.never_text')),
    h(
      'div',
      { class: 'rt-filters' },
      h('div', { class: 'field' }, h('span', { class: 'fix-label' }, t('routing.window')), winPick),
      client.el,
      purpose.el,
      h('div', { class: 'row gap wrap dec-toggles' }, low.el, err.el, reset),
    ),
    notes,
    detailHost,
    card(t('decv.list_title'), h('div', { class: 'stack-v tight' }, countText, listHost)),
    escCard,
  );
}
