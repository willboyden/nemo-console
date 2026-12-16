import { NcView } from '../components/base.js';
import { t } from '../i18n.js';
import { genericSystemView } from '../components/generic-system.js';
import { decisionCards } from '../decision/status-cards.js';
import { decideTab } from '../decision/decide-tab.js';
import { tracesTab } from '../decision/traces-tab.js';
import { usesTab } from '../decision/uses-tab.js';
// NVIDIA Nemotron Decision (addendum 9.18): a model that writes no text and answers questions about a state with a probability per option. Status is the generic view with the decision log's cards (they are
// drawn from files, so they stay while the engine is down), then the page's own Decide, Traces and Where to use it; Config and Actions come from the generic view. It cannot chat, so there is no playground.
const DESC = {
  system: 'decision',
  stats: ['dec.requests_total', 'dec.errors_total', 'dec.in_flight', 'dec.input_tokens_total', 'dec.records_dropped_total', 'dec.card_free_mib'],
  charts: ['dec.in_flight', 'dec.input_tokens_total'],
  windows: ['1h', '24h', '7d'],
  defaultWindow: '24h',
  noEvents: true,
  extrasAlways: true,
  extras: (scope, shared) => decisionCards(scope, shared).el,
  extraTabs: () => [
    { id: 'decide', label: t('tab.decide'), render: (s) => decideTab(s) },
    { id: 'traces', label: t('tab.traces'), render: (s, ctx) => tracesTab(s, ctx) },
    { id: 'uses', label: t('tab.uses'), render: (s, ctx) => usesTab(s, ctx) },
  ],
};
class NcDecision extends NcView {
  setup() {
    genericSystemView(this, DESC);
  }
}
customElements.define('nc-decision', NcDecision);
