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
 * An element without semantics (div, span) works as a control but is not a control in the
 * accessibility tree, from which a browser agent plans its actions.
 *
 * The DOM does not show listeners from `addEventListener`. So an inline handler attribute is a
 * violation, and `cursor: pointer` alone is needs-review.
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

const NESTED_CONTROL = 'a[href], button, input, select, textarea, [role="button"], [role="link"]';

/**
 * Does this element contain a control that an agent can use? A `<div onclick>` around a real `<a
 * href>` gives the agent the link, so the result is needs-review.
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
    if (withinControl(node)) return false; // inside a real control
    if (explicitRole(node) !== '') return false; // has a role: the naming rules cover it
    if (isFocusable(node)) return false; // tabindex or native: operable
    if (hasInlineHandler(node)) return true;

    // `cursor: pointer` suggests a control, but each card and banner uses it. So this path applies
    // only to named elements with few children, and gives needs-review only.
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
