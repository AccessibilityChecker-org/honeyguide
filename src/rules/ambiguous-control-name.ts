import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import { accessibleName, withinControl } from '../dom-utils.js';

/**
 * An actionable element HAS a name, but the name does not let an agent tell
 * what it does. Conformance tooling checks only that a name EXISTS, so
 * "click here" passes everywhere.
 *
 * Two tiers, because WCAG 2.4.4 explicitly permits generic link text when the
 * surrounding context disambiguates it:
 *   - VIOLATION for names meaningless in any context (bare punctuation and
 *     arrows, "click here", "link", "button")
 *   - NEEDS-REVIEW for context-dependent generics ("read more", "view"), which
 *     are often fine and are a frequent agent tripwire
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

/**
 * Does this label contain a letter or a digit in ANY writing system?
 *
 * The Unicode property escapes are what make this script-independent: an
 * ASCII-only test reports every short Cyrillic, CJK or Devanagari label as
 * meaningless.
 */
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
    if (name === '') return true; // a missing name is conformance tooling's job, not ours
    if (MEANINGLESS_NAMES.has(name)) return false;
    // Bare punctuation or arrow glyphs. Tested for the ABSENCE of letters in
    // any script, not the absence of ASCII: "Да", "保存" and "送信" are names.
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
