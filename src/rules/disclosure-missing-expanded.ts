import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import { attribute, explicitRole, tagName } from '../dom-utils.js';

/**
 * A disclosure or popup trigger does not expose `aria-expanded`. An agent reads
 * open/closed state from the accessibility tree; without it the agent cannot
 * tell whether its click opened the menu, so it repeats the click or gives up.
 *
 * Deliberately narrow so it stays additive: ARIA marks aria-checked and
 * aria-selected as REQUIRED states for checkbox, radio, switch, tab and option,
 * and conformance tooling already flags those. ARIA marks `aria-expanded` as
 * OPTIONAL, so nothing flags a disclosure that omits it. That gap is this rule.
 */
export const disclosureMissingExpanded = defineRule({
  id: 'disclosure-missing-expanded',
  name: 'Disclosure missing aria-expanded',
  agentImpact: AGENT_IMPACT.MODERATE,
  wcag: '4.1.2 Name, Role, Value (informative)',
  selector: '[aria-haspopup]:not([aria-hidden="true"])',
  matches(node: Element): boolean {
    if (attribute(node, 'aria-haspopup').toLowerCase() === 'false') return false;
    // Native select, details and summary manage their own state.
    const name = tagName(node);
    return name !== 'select' && name !== 'details' && name !== 'summary';
  },
  evaluate(node: Element) {
    const present = node.hasAttribute('aria-expanded');
    this.data({
      role: explicitRole(node) || tagName(node),
      missing: present ? null : 'aria-expanded',
    });
    // Needs-review rather than a violation: aria-expanded is ARIA-optional, and
    // corpus data showed agents routinely completing flows without it. It
    // degrades reliability; it rarely blocks.
    return present ? true : undefined;
  },
  messages: {
    incomplete:
      'This popup/disclosure trigger has no aria-expanded, so an agent cannot confirm whether the menu it controls is open: verify the flow still works without it.',
  },
  rationale:
    'Agents poll the accessibility tree for state. A trigger with aria-haspopup but no aria-expanded reads as stateless: after clicking, the agent cannot confirm the menu opened. This degrades reliability but, per corpus validation, rarely blocks outright, so Honeyguide flags it for review. ARIA treats aria-expanded as optional, so conformance tools do not flag its absence at all.',
  remediation:
    'Add aria-expanded to the trigger and keep it in sync (true when the controlled menu or region is open, false when closed). Pair it with aria-controls pointing at the region.',
  references: [
    'https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/',
    'https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Attributes/aria-expanded',
  ],
});
