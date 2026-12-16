// The Nemotron Decision page's Decide tab (addendum 9.18): one request built in a form (or as JSON), sent through the console to the recording gateway, and its answers as probability bars. The same
// request can be read in both attention layouts and compared. Admins only (the route is); a viewer sees the form with the reason. Nothing is stored: the draft lives in this module until the page is
// reloaded, so a look at another tab does not lose it. Every string that comes back is text.
import { h } from '../dom.js';
import { t } from '../i18n.js';
import { describeError } from '../errors.js';
import { fmtInt, fmtMs } from '../format.js';
import { isAdmin, store } from '../app-context.js';
import { announce } from '../components/live.js';
import { badge, btn, adminBtn, card, select } from '../components/ui.js';
import { segPicker } from '../charts/controls.js';
import { swap } from '../charts/parts.js';
import { LAYOUTS, TYPES, MAX_QUESTIONS, emptyDraft, emptyQuestion, freeId, parseJson, draftRequest, requestProblems, requestDraft, answers, compareAnswers } from '../decision-model.js';
import { pct, typeBadge, optionBars, pickedText, traceIdBlock } from './parts.js';

const PURPOSE = 'console-decide'; // the label these requests carry in the decision log
let draft = null,
  draftKey = null; // the key the draft was typed under: another sign-in in the same tab does not inherit the text
/** Put a preset into the form (the "Try it" button of the suggestions). */
export function setDraft(request, layout) {
  draft = requestDraft(request, layout);
  draftKey = store.get().apiKey;
}

let uid = 0;
/** A labelled control: the label is tied to it by id. */
const lab = (label, control, hint, cls = '') => {
  control.id ||= `dec-f${++uid}`;
  return h('div', { class: `field ${cls}`.trim() }, h('label', { for: control.id }, label), control, hint ? h('div', { class: 'hint' }, hint) : null);
};
const textInput = (value, onInput, attrs = {}) => h('input', { type: 'text', value, autocomplete: 'off', spellcheck: 'false', ...attrs, onInput: (e) => onInput(e.target.value) });
const area = (value, onInput, attrs = {}) => h('textarea', { value, rows: 3, spellcheck: 'false', ...attrs, onInput: (e) => onInput(e.target.value) });

export const problemText = (p) => t(`decv.p_${p.code}`, { id: p.id ?? '', name: p.name ?? '', detail: p.detail ?? '' });

export function decideTab(scope) {
  if (draftKey !== store.get().apiKey) draft = null;
  draftKey = store.get().apiKey;
  draft ||= emptyDraft();
  let view = 'form', // 'form' | 'json'
    raw = '',
    busy = false;
  const formHost = h('div', { class: 'stack-v' });
  const problemsHost = h('div', { 'aria-live': 'polite' });
  const resultHost = h('div', { class: 'stack-v dec-results' });

  // ---------------------------------------------------------------- the request, from whichever view is open
  /** {request, layout, problems} of what would be sent now. */
  function current() {
    if (view === 'form') return { ...draftRequest(draft), layout: draft.layout };
    const p = parseJson(raw);
    if (p.error) return { request: null, layout: draft.layout, problems: [{ code: 'request_json', detail: p.error }] };
    return { request: p.value, layout: p.value?.layout ?? draft.layout, problems: requestProblems(p.value) };
  }
  let shown = false; // problems are listed after the first try, then kept up to date while typing
  function check() {
    const c = current();
    swap(
      problemsHost,
      shown && c.problems.length
        ? h(
            'div',
            { class: 'note warn dec-problems' },
            h('strong', t('decv.fix_first')),
            h(
              'ul',
              c.problems.map((p) => h('li', problemText(p))),
            ),
          )
        : null,
    );
    return c;
  }
  const touched = () => shown && check();

  // ---------------------------------------------------------------- the form
  const stateNote = h('p', { class: 'hint', role: 'status' });
  function stateCheck() {
    const bad = draft.stateMode === 'json' && draft.state.trim() ? parseJson(draft.state).error : null;
    stateNote.className = bad ? 'bad-text small' : 'hint';
    stateNote.textContent = bad ? t('decv.state_json_bad', { detail: bad }) : t(draft.stateMode === 'json' ? 'decv.state_json_hint' : 'decv.state_hint');
    stateBox.setAttribute('aria-invalid', bad ? 'true' : 'false');
  }
  const stateBox = area('', () => {}, { rows: 7, class: 'dec-state', 'aria-label': t('decv.state') });
  stateBox.addEventListener('input', () => {
    draft.state = stateBox.value;
    stateCheck();
    touched();
  });
  const stateMode = segPicker({
    values: ['text', 'json'],
    current: () => draft.stateMode,
    labelOf: (v) => t(`decv.mode_${v}`),
    label: t('decv.state_mode'),
    onPick: (v) => {
      draft.stateMode = v;
      stateMode.redraw();
      stateCheck();
      touched();
    },
  });

  /** A row of inputs with a remove button; `min` rows always stay. */
  const removeBtn = (label, disabled, onClick) => btn('', { icon: 'close', size: 'sm', kind: 'ghost', title: label, ariaLabel: label, disabled, onClick });

  function questionEditor(q, i) {
    const redraw = () => drawForm(i);
    const n = i + 1;
    const body = h('div', { class: 'stack-v tight' });
    if (q.type === 'choice')
      body.append(
        h('div', { class: 'fix-label' }, t('decv.options')),
        ...q.options.map((o, k) =>
          h(
            'div',
            { class: 'dec-rowedit' },
            textInput(
              o.name,
              (v) => {
                o.name = v;
                touched();
              },
              { placeholder: t('decv.option_name'), 'aria-label': t('decv.option_name_n', { n: k + 1, q: n }) },
            ),
            textInput(
              o.desc,
              (v) => {
                o.desc = v;
                touched();
              },
              { placeholder: t('decv.option_desc'), 'aria-label': t('decv.option_desc_n', { n: k + 1, q: n }) },
            ),
            removeBtn(t('decv.remove_option', { n: k + 1, q: n }), q.options.length <= 2, () => {
              q.options.splice(k, 1);
              redraw();
            }),
          ),
        ),
        h(
          'div',
          btn(t('decv.add_option'), {
            icon: 'plus',
            size: 'sm',
            onClick: () => {
              q.options.push({ name: '', desc: '' });
              redraw();
            },
          }),
        ),
      );
    else if (q.type === 'score')
      body.append(
        h('div', { class: 'fix-label' }, t('decv.levels')),
        ...q.levels.map((l, k) =>
          h(
            'div',
            { class: 'dec-rowedit level' },
            h('span', { class: 'num muted', 'aria-hidden': 'true' }, String(k)),
            textInput(
              l,
              (v) => {
                q.levels[k] = v;
                touched();
              },
              { placeholder: t(k === 0 ? 'decv.level_low' : k === q.levels.length - 1 ? 'decv.level_high' : 'decv.level_mid'), 'aria-label': t('decv.level_n', { n: k, q: n }) },
            ),
            removeBtn(t('decv.remove_level', { n: k, q: n }), q.levels.length <= 2, () => {
              q.levels.splice(k, 1);
              redraw();
            }),
          ),
        ),
        h(
          'div',
          btn(t('decv.add_level'), {
            icon: 'plus',
            size: 'sm',
            onClick: () => {
              q.levels.push('');
              redraw();
            },
          }),
        ),
      );
    else
      body.append(
        h(
          'div',
          { class: 'dec-yesno' },
          lab(
            t('decv.yes_means'),
            textInput(q.yes, (v) => {
              q.yes = v;
              touched();
            }),
          ),
          lab(
            t('decv.no_means'),
            textInput(q.no, (v) => {
              q.no = v;
              touched();
            }),
          ),
        ),
      );
    return h(
      'fieldset',
      { class: 'dec-question' },
      h('legend', t('decv.question_n', { n })),
      h(
        'div',
        { class: 'dec-qhead' },
        lab(
          t('decv.q_id'),
          textInput(
            q.id,
            (v) => {
              q.id = v;
              touched();
            },
            { maxlength: 80 },
          ),
        ),
        lab(
          t('decv.q_type'),
          select(
            TYPES.map((v) => ({ value: v, label: t(`decv.type_${v}`) })),
            q.type,
            (v) => {
              q.type = v;
              redraw();
            },
          ),
        ),
        removeBtn(t('decv.remove_question', { n }), draft.questions.length <= 1, () => {
          draft.questions.splice(i, 1);
          drawForm(Math.max(0, i - 1));
        }),
      ),
      lab(
        t('decv.q_instructions'),
        area(
          q.instructions,
          (v) => {
            q.instructions = v;
            touched();
          },
          { rows: 2, placeholder: t('decv.q_instructions_ph') },
        ),
      ),
      body,
    );
  }

  const rawBox = area(
    '',
    (v) => {
      raw = v;
      rawCheck();
      touched();
    },
    { rows: 20, class: 'dec-raw', 'aria-label': t('decv.raw') },
  );
  const rawNote = h('p', { class: 'hint', role: 'status' });
  function rawCheck() {
    const bad = parseJson(raw).error;
    rawNote.className = bad ? 'bad-text small' : 'hint';
    rawNote.textContent = bad ? t('decv.raw_bad', { detail: bad }) : t('decv.raw_hint');
    rawBox.setAttribute('aria-invalid', bad ? 'true' : 'false');
  }

  /** Draw the open view; `focus` = the question whose first field gets the focus after its rows changed. */
  function drawForm(focus = null) {
    if (view === 'json') {
      swap(formHost, rawBox, rawNote);
      rawBox.value = raw;
      rawCheck();
      return;
    }
    stateBox.value = draft.state;
    stateMode.redraw();
    stateCheck();
    const qs = h('div', { class: 'stack-v' }, draft.questions.map(questionEditor));
    swap(
      formHost,
      h('div', { class: 'field' }, h('div', { class: 'row gap wrap between' }, h('span', { class: 'fix-label' }, t('decv.state')), stateMode), stateBox, stateNote),
      qs,
      h(
        'div',
        btn(t('decv.add_question'), {
          icon: 'plus',
          size: 'sm',
          disabled: draft.questions.length >= MAX_QUESTIONS,
          onClick: () => {
            draft.questions.push(emptyQuestion('noul', freeId(draft.questions)));
            drawForm(draft.questions.length - 1);
          },
        }),
      ),
    );
    if (focus != null) qs.children[focus]?.querySelector('input')?.focus();
    touched();
  }

  const viewPick = segPicker({
    values: ['form', 'json'],
    current: () => view,
    labelOf: (v) => t(`decv.view_${v}`),
    label: t('decv.view'),
    onPick: (v) => {
      if (v === view) return;
      if (v === 'json') {
        raw = JSON.stringify(draftRequest(draft).request, null, 2);
        view = 'json';
      } else {
        const p = parseJson(raw);
        const bad = p.error ? [{ code: 'request_json', detail: p.error }] : requestProblems(p.value).filter((x) => ['not_object', 'no_questions', 'type'].includes(x.code));
        if (bad.length) {
          // the form could not show this: stay, and say why
          shown = true;
          check();
          return;
        }
        draft = requestDraft(p.value, draft.layout);
        view = 'form';
      }
      viewPick.redraw();
      drawForm();
      check();
    },
  });

  const layoutSel = select(
    LAYOUTS.map((v) => ({ value: v, label: t(`decv.layout_${v}`) })),
    draft.layout,
    (v) => {
      draft.layout = v;
    },
  );

  // ---------------------------------------------------------------- sending
  const call = (request, layout) => scope.api.decide({ state: request.state, questions: request.questions, layout, purpose: PURPOSE });

  const meta = (r) =>
    h(
      'div',
      { class: 'row gap wrap' },
      badge(t('decv.r_total', { v: fmtMs(r.total_ms) }), 'muted'),
      badge(t('decv.r_engine', { v: fmtMs(r.engine_ms) }), 'muted'),
      r.usage?.input_tokens != null ? badge(t('decv.r_tokens', { n: fmtInt(r.usage.input_tokens) }), 'muted') : null,
      r.model ? badge(String(r.model), 'muted') : null,
    );
  const traceOf = (r) =>
    r.trace_id ? h('div', { class: 'stack-v tight' }, traceIdBlock(r.trace_id), h('a', { href: `#/decision?tab=traces&trace=${encodeURIComponent(r.trace_id)}` }, t('decv.open_trace'))) : null;
  const answerBlock = (v) =>
    h(
      'section',
      { class: 'dec-answer', 'aria-label': t('decv.answer_to', { id: v.id }) },
      h('header', { class: 'row gap wrap between' }, h('h3', { class: 'dec-id' }, v.id), typeBadge(v.type)),
      h('p', { class: 'dec-picked' }, pickedText(v)),
      optionBars(v),
      v.confidence == null || Math.abs(v.confidence - (v.pTop ?? -1)) < 0.0005
        ? null /* the engine reports the top probability as its confidence: said once */
        : h('p', { class: 'muted small' }, t('decv.engine_confidence', { p: pct(v.confidence) })),
    );
  const notCalibrated = () => h('p', { class: 'note info' }, t('decv.not_calibrated'));

  const VERDICT = { same: ['=', 'ok'], shift: ['≈', 'info'], differs: ['≠', 'warn'], missing: ['?', 'bad'] };
  function showOne(r, request) {
    swap(resultHost, card(t('decv.result'), h('div', { class: 'stack-v' }, meta(r), h('div', { class: 'dec-answers' }, answers(r, request.questions).map(answerBlock)), notCalibrated(), traceOf(r))));
  }
  function showBoth(a, b, request) {
    const rows = compareAnswers(answers(a, request.questions), answers(b, request.questions));
    const differ = rows.filter((r) => r.verdict === 'differs' || r.verdict === 'missing').length;
    const side = (v, layout) =>
      h('div', { class: 'dec-side' }, h('h4', t(`decv.layout_short_${layout}`)), v ? [h('p', { class: 'dec-picked' }, pickedText(v)), optionBars(v)] : h('p', { class: 'muted' }, t('decv.no_answer')));
    swap(
      resultHost,
      card(
        t('decv.compare_title'),
        h(
          'div',
          { class: 'stack-v' },
          h('p', { role: 'status' }, differ ? t('decv.compare_differ', { count: differ, total: rows.length }) : t('decv.compare_same')),
          h(
            'div',
            { class: 'tablewrap' },
            h(
              'table',
              { class: 'compact', 'aria-label': t('decv.compare_times') },
              h(
                'thead',
                h(
                  'tr',
                  h('th', { scope: 'col' }, t('decv.layout')),
                  h('th', { scope: 'col', class: 'al-right' }, t('decv.whole')),
                  h('th', { scope: 'col', class: 'al-right' }, t('decv.engine')),
                  h('th', { scope: 'col', class: 'al-right' }, t('decv.col_tokens')),
                ),
              ),
              h(
                'tbody',
                [a, b].map((r, i) =>
                  h(
                    'tr',
                    h('td', t(`decv.layout_short_${LAYOUTS[i]}`)),
                    h('td', { class: 'num al-right' }, fmtMs(r.total_ms)),
                    h('td', { class: 'num al-right' }, fmtMs(r.engine_ms)),
                    h('td', { class: 'num al-right' }, fmtInt(r.usage?.input_tokens)),
                  ),
                ),
              ),
            ),
          ),
          rows.map((r) =>
            h(
              'section',
              { class: `dec-compare v-${r.verdict}`, 'aria-label': t('decv.answer_to', { id: r.id }) },
              h(
                'header',
                { class: 'row gap wrap between' },
                h('h3', { class: 'dec-id' }, r.id),
                badge(
                  `${VERDICT[r.verdict][0]} ${t(`decv.v_${r.verdict}`)}${r.shift != null && r.verdict !== 'same' ? ` · ${t('decv.v_by', { points: (r.shift * 100).toFixed(1) })}` : ''}`,
                  VERDICT[r.verdict][1],
                ),
              ),
              h('div', { class: 'dec-sides' }, side(r.a, LAYOUTS[0]), side(r.b, LAYOUTS[1])),
            ),
          ),
          notCalibrated(),
          h('p', { class: 'muted small' }, t('decv.compare_note')),
        ),
      ),
    );
  }

  async function run(both) {
    if (busy || !isAdmin()) return;
    shown = true;
    const { request, layout, problems } = check();
    if (problems.length) {
      announce(t('decv.fix_first'));
      return;
    }
    busy = true;
    runBtn.disabled = bothBtn.disabled = true;
    swap(resultHost, h('p', { class: 'note info', role: 'status' }, t(both ? 'decv.running_both' : 'decv.running')));
    try {
      if (both) {
        const a = await call(request, LAYOUTS[0]);
        const b = await call(request, LAYOUTS[1]);
        if (scope.alive) showBoth(a, b, request);
      } else {
        const r = await call(request, layout);
        if (scope.alive) showOne(r, request);
      }
      if (scope.alive) announce(t('decv.done'));
    } catch (e) {
      if (scope.alive) swap(resultHost, h('div', { class: 'note bad', role: 'alert' }, h('strong', t('decv.failed')), h('p', e?.code === 'not_running' ? t('decv.not_running') : describeError(e))));
    } finally {
      busy = false;
      runBtn.disabled = bothBtn.disabled = false;
    }
  }
  const runBtn = adminBtn(t('decv.run'), { kind: 'primary', icon: 'play', onClick: () => run(false) });
  const bothBtn = adminBtn(t('decv.run_both'), { onClick: () => run(true) });
  formHost.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      run(false);
    }
  });

  drawForm();
  return h(
    'div',
    { class: 'stack-v dec-decide' },
    h('p', { class: 'note info' }, t('decv.not_saved')),
    isAdmin() ? null : h('p', { class: 'note warn', role: 'status' }, t('decv.viewer')),
    card(
      t('decv.request'),
      h(
        'div',
        { class: 'stack-v' },
        formHost,
        lab(t('decv.layout'), layoutSel, t('decv.layout_hint'), 'dec-layout'),
        problemsHost,
        h('div', { class: 'row gap wrap' }, runBtn, bothBtn, h('span', { class: 'hint' }, t('decv.run_hint'))),
      ),
      [
        viewPick,
        btn(t('decv.reset'), {
          size: 'sm',
          onClick: () => {
            draft = emptyDraft();
            layoutSel.value = draft.layout;
            view = 'form';
            shown = false;
            viewPick.redraw();
            drawForm();
            check();
            swap(resultHost);
          },
        }),
      ],
    ),
    resultHost,
  );
}
