import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import { accessibleName, withinControl } from '../dom-utils.js';

/**
 * An actionable element has a name, but the name does not tell an agent what the element does.
 *
 * WCAG 2.4.4 permits generic link text when the context makes it clear. So a name without meaning
 * in each context ("click here", "link", an arrow) is a violation, and a generic name that depends
 * on context ("read more", "view") is needs-review.
 */
const MEANINGLESS_NAMES: ReadonlySet<string> = new Set([
  'click here',
  'here',
  'link',
  'button',
  'this',
  'this link',
  '.',
  '…',
  '...',
]);

/** A letter or a digit in each script: an ASCII-only test reports short Cyrillic or CJK labels. */
function hasLetterOrDigit(name: string): boolean {
  return /[\p{L}\p{N}]/u.test(name);
}

const CONTEXT_DEPENDENT_NAMES: ReadonlySet<string> = new Set([
  'read more',
  'more',
  'learn more',
  'details',
  'view',
  'view details',
  'open',
  'continue',
  'go',
  'ok',
  'select',
  'choose',
  'submit',
  'download',
  'see more',
]);

export const ambiguousControlName = defineRule({
  id: 'ambiguous-control-name',
  name: 'Ambiguous control name',
  agentImpact: AGENT_IMPACT.SERIOUS,
  failureCode: 'F1',
  wcag: '2.4.4 Link Purpose (informative)',
  selector:
    'a[href], button, [role="button"], [role="link"], input[type="submit"], input[type="button"]',
  matches(node: Element): boolean {
    return !withinControl(node);
  },
  evaluate(node: Element) {
    const name = accessibleName(node).toLowerCase().replace(/\s+/g, ' ').trim();
    this.data({ name });
    if (name === '') return true; // conformance tools report a missing name
    if (MEANINGLESS_NAMES.has(name)) return false;
    if (name.length <= 3 && !hasLetterOrDigit(name)) return false;
    if (CONTEXT_DEPENDENT_NAMES.has(name)) return undefined;
    return true;
  },
  messages: {
    fail: 'This control\'s name ("{{name}}") is meaningless out of context, so an agent cannot tell what it does.',
    incomplete:
      'This control\'s name ("{{name}}") is generic; confirm nearby context makes its purpose clear to an agent.',
  },
  rationale:
    'Agents disambiguate targets by accessible name. Names like "click here" or a bare arrow carry no task meaning and collide with other controls, causing wrong-click errors that compound across a flow. Context-dependent generics ("read more") are flagged for review rather than failed, per WCAG 2.4.4.',
  remediation:
    'Give each control a unique, purpose-describing name. "Add to cart", not "Add"; "Continue to shipping", not "Continue". Prefer visible text; use aria-label only when the visible text cannot carry the purpose.',
  references: [
    'https://www.w3.org/WAI/WCAG22/Understanding/link-purpose-in-context.html',
    'https://www.nngroup.com/articles/ai-agents-as-users/',
  ],
});
