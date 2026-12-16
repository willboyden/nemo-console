// The Nemotron Decision page's "Where to use it" tab (addendum 9.18): what the operator measured on their own labelled data, then one card per place a decision model fits, from
// i18n/decision-uses.en.json. A card says what to ask, why, how to wire it, what to watch, whether it works as it is, links the console page it concerns, puts its synthetic example into Decide and
// copies it as a curl command. All text (the file's and the server's) goes in as text nodes, `code` spans included.
import { h, copyText } from '../dom.js';
import { t } from '../i18n.js';
import { describeError } from '../errors.js';
import { fmtInt, fmtMs, fmtTick } from '../format.js';
import { richRuns } from '../help.js';
import { badge, btn, card, errorBox, skeleton } from '../components/ui.js';
import { toast } from '../components/toast.js';
import { snippetBlock } from '../rt/ui.js';
import { swap } from '../charts/parts.js';
import { curlText } from '../decision-model.js';
import { setDraft } from './decide-tab.js';
import { pct } from './parts.js';

const USES_URL = 'i18n/decision-uses.en.json';
let pending = null;
/** The suggestions file, fetched once per page load; a failed fetch is not cached. */
export function loadUses(url = USES_URL) {
  pending ||= fetch(url)
    .then((r) => {
      if (!r.ok) throw new Error(`suggestions load failed: ${r.status}`);
      return r.json();
    })
    .catch((e) => {
      pending = null;
      throw e;
    });
  return pending;
}

const rich = (text, cls) =>
  richRuns(text).map((runs) =>
    h(
      'p',
      { class: cls },
      runs.map((r) => (r.code ? h('code', r.text) : r.text)),
    ),
  );
const inline = (text) => richRuns(text).flatMap((runs) => runs.map((r) => (r.code ? h('code', r.text) : r.text)));

const metricText = (m) => (m.unit === 'ratio' ? pct(m.value) : m.unit === 'ms' ? fmtMs(m.value) : fmtTick(m.value));
const layoutText = (v) => (v && t(`decv.layout_short_${v}`) !== `decv.layout_short_${v}` ? t(`decv.layout_short_${v}`) : (v ?? '–'));

function evalsCard(scope) {
  const host = h('div', skeleton(1));
  scope.api
    .decisionEvals()
    .then((d) => {
      if (!scope.alive) return;
      const evals = Array.isArray(d?.evals) ? d.evals : [];
      swap(
        host,
        evals.length
          ? [
              h(
                'div',
                { class: 'tablewrap' },
                h(
                  'table',
                  { class: 'compact dec-evals', 'aria-label': t('decv.evals_title') },
                  h(
                    'thead',
                    h(
                      'tr',
                      ['ev_what', 'ev_n', 'ev_metrics', 'ev_layout', 'ev_date'].map((k) => h('th', { scope: 'col', class: k === 'ev_n' ? 'al-right' : '' }, t(`decv.${k}`))),
                    ),
                  ),
                  h(
                    'tbody',
                    evals.map((e) =>
                      h(
                        'tr',
                        h('td', h('strong', String(e.title ?? e.id ?? '–')), e.note ? h('div', { class: 'muted small' }, String(e.note)) : null),
                        h('td', { class: 'num al-right' }, fmtInt(e.n)),
                        h(
                          'td',
                          h(
                            'div',
                            { class: 'dec-metrics' },
                            (e.metrics || []).map((m) => h('span', { class: 'dec-metric' }, h('span', { class: 'muted small' }, String(m.name)), h('strong', { class: 'num' }, metricText(m)))),
                          ),
                        ),
                        h('td', layoutText(e.layout)),
                        h('td', { class: 'num nowrap' }, String(e.date ?? '–')),
                      ),
                    ),
                  ),
                ),
              ),
            ]
          : h('p', { class: 'muted' }, inline(t('decv.evals_none'))),
      );
    })
    .catch((e) => scope.alive && swap(host, h('p', { class: 'note warn', role: 'status' }, describeError(e))));
  return card(t('decv.evals_title'), h('div', { class: 'stack-v tight' }, h('p', { class: 'hint' }, t('decv.evals_hint')), host));
}

function useCard(u, { api, url, ctx }) {
  const copyCurl = async () => {
    const ok = await copyText(curlText({ url, model: api.model, request: u.request, layout: u.layout, purpose: u.id }));
    toast(ok ? t('common.copied') : t('common.copy_failed'), { kind: ok ? 'ok' : 'bad', timeout: 1800 });
  };
  const part = (key, body) => [h('h4', t(`decv.use_${key}`)), body];
  return h(
    'article',
    { class: 'card dec-use', 'aria-label': u.title, id: `use-${u.id}` },
    h('header', { class: 'card-head' }, h('h3', u.title), u.ready === 'now' ? badge(`✓ ${t('decv.ready_now')}`, 'ok') : badge(`◌ ${t('decv.ready_change')}`, 'warn')),
    h(
      'div',
      { class: 'card-body dec-use-body' },
      h('p', { class: 'muted small' }, u.place),
      u.needs ? h('p', { class: 'note warn' }, inline(u.needs)) : null,
      part('question', h('blockquote', { class: 'dec-ask' }, u.question)),
      part('why', rich(u.why)),
      h(
        'details',
        h('summary', t('decv.use_how')),
        h(
          'ol',
          { class: 'dec-how' },
          u.how.map((s) => h('li', inline(s))),
        ),
        u.snippet ? snippetBlock(u.snippet, t('decv.use_snippet')) : null,
      ),
      part('watch', rich(u.watch)),
      h(
        'div',
        { class: 'row gap wrap dec-use-actions' },
        btn(t('decv.try_it'), {
          icon: 'play',
          size: 'sm',
          kind: 'primary',
          ariaLabel: t('decv.try_it_for', { title: u.title }),
          onClick: () => {
            setDraft(u.request, u.layout);
            ctx.goTab('decide');
          },
        }),
        btn(t('decv.copy_curl'), { icon: 'copy', size: 'sm', ariaLabel: t('decv.copy_curl_for', { title: u.title }), onClick: copyCurl }),
        u.route ? h('a', { class: 'btn sm', href: `#${u.route}` }, t('help.open_page', { page: t(`nav.${u.route.slice(1)}`) })) : null,
      ),
    ),
  );
}

export function usesTab(scope, ctx) {
  const host = h('div', skeleton(4));
  async function load() {
    try {
      const doc = await loadUses();
      if (!scope.alive) return;
      // the gateway's own address when the status names one, else the file's default
      const ep = (ctx?.lastStatus?.()?.endpoints || []).find((e) => e.role === 'api' && /^http:/.test(e.url ?? ''))?.url;
      const url = ep ? `${ep.replace(/\/(v1(\/systemone)?)?\/?$/, '')}/v1/systemone` : doc.api.url;
      const opts = { api: doc.api, url, ctx };
      const now = doc.uses.filter((u) => u.ready === 'now'),
        later = doc.uses.filter((u) => u.ready !== 'now');
      swap(
        host,
        h(
          'div',
          { class: 'stack-v' },
          ...[
            ['now', now],
            ['change', later],
          ]
            .filter(([, l]) => l.length)
            .map(([k, l]) =>
              h(
                'section',
                { class: 'stack-v', 'aria-label': t(`decv.group_${k}`) },
                h('h2', t(`decv.group_${k}`)),
                h(
                  'div',
                  { class: 'dec-uses' },
                  l.map((u) => useCard(u, opts)),
                ),
              ),
            ),
        ),
      );
    } catch (e) {
      if (scope.alive) swap(host, errorBox(e, load));
    }
  }
  load();
  return h('div', { class: 'stack-v' }, h('p', { class: 'note info' }, t('decv.uses_note')), evalsCard(scope), host);
}
