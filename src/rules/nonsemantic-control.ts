import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import {
  accessibleName,
  explicitRole,
  hasDescendant,
  isFocusable,
  looksClickableByCursor,
  withinControl,
} from '../dom-utils.js';

/**
 * A non-semantic element (div, span, ...) is wired as a control but is not
 * exposed as one in the accessibility tree. A browser agent plans actions from
 * that tree, so a click-handler `<div>` with no role is invisible as an action:
 * the agent cannot see there is a button there.
 *
 * Static analysis has a known limit here. Listeners added with
 * `addEventListener` are not observable from the DOM, so an inline handler
 * attribute is treated as a violation while a bare `cursor: pointer` is
 * reported as needs-review rather than guessed at.
 */
const INLINE_HANDLER_ATTRIBUTES = [
  'onclick',
  'onmousedown',
  'onmouseup',
  'ng-click',
  '@click',
  'data-onclick',
] as const;

function hasInlineHandler(node: Element): boolean {
  return INLINE_HANDLER_ATTRIBUTES.some((attribute) => node.hasAttribute(attribute));
}

/** A real control inside this element's subtree, reachable without it. */
const NESTED_CONTROL = 'a[href], button, input, select, textarea, [role="button"], [role="link"]';

/**
 * Does this element already contain a control an agent can use?
 *
 * `withinControl` looks only at ANCESTORS, so the near-universal "clickable
 * card" — a `<div onclick>` wrapping a real `<a href>` — was reported as a
 * blocker whose message says an agent cannot identify the action, while the
 * inner link gives the agent exactly that. The wrapper is still a second,
 * unexposed control, so this is needs-review rather than inapplicable: worth
 * mentioning, not worth blocking on.
 */
function containsControl(node: Element): boolean {
  return hasDescendant(node, NESTED_CONTROL);
}

export const nonsemanticControl = defineRule({
  id: 'nonsemantic-control',
  name: 'Non-semantic control',
  agentImpact: AGENT_IMPACT.BLOCKER,
  failureCode: 'F1',
  wcag: '4.1.2 Name, Role, Value',
  selector: 'div, span, li, td, i, b, section, article, p, img, svg',
  matches(node: Element): boolean {
    if (withinControl(node)) return false; // already inside a real control
    if (explicitRole(node) !== '') return false; // has a role: naming rules cover it
    if (isFocusable(node)) return false; // tabindex or native: operable
    if (hasInlineHandler(node)) return true;

    // A browser, or jsdom 31 or later. `cursor: pointer` hints at clickability,
    // but every card and banner uses it, so this path is constrained to leaf-ish
    // named elements and only ever produces needs-review.
    if (looksClickableByCursor(node) === true) {
      const name = accessibleName(node);
      return name.length >= 1 && name.length <= 60 && node.childElementCount <= 3;
    }
    return false;
  },
  evaluate(node: Element) {
    const inlineHandler = hasInlineHandler(node);
    const wrapsControl = containsControl(node);
    this.data({
      name: accessibleName(node).slice(0, 80),
      via: inlineHandler ? 'inline-handler' : 'cursor-pointer',
      wrapsControl,
    });
    if (inlineHandler && !wrapsControl) return false;
    return undefined;
  },
  messages: {
    fail: 'This element behaves like a control but has no role/tabindex, so an agent cannot identify it as actionable.',
    incomplete:
      'This element looks clickable but exposes no role. If it wraps a real link or button an agent can still act; otherwise confirm whether it is an interactive control.',
  },
  rationale:
    'Browser agents plan clicks from the accessibility tree. A non-semantic element with a click handler is not represented as an actionable node, so the agent cannot target it: the same failure that hides the control from screen-reader users. Static analysis can only prove this for INLINE handlers; framework apps attach handlers via addEventListener, so those surface as needs-review through the cursor signal rather than as violations.',
  remediation:
    'Use a native <button> or <a href>, or add role="button" plus tabindex="0" and a keyboard handler. Native elements are always preferable.',
  references: [
    'https://www.w3.org/WAI/ARIA/apg/patterns/button/',
    'https://www.nngroup.com/articles/ai-agents-as-users/',
  ],
});
