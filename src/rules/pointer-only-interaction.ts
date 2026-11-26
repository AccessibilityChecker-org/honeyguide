import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import { attribute } from '../dom-utils.js';

/**
 * F4 (experimental): an interaction that seems to need a pointer gesture (hover, drag) with no
 * click or keyboard equivalent. Static analysis cannot see CSS `:hover` menus or drag handlers, so
 * the rule reports needs-review on the signals that it can detect.
 */
export const pointerOnlyInteraction = defineRule({
  id: 'pointer-only-interaction',
  name: 'Pointer-only interaction (experimental)',
  agentImpact: AGENT_IMPACT.MODERATE,
  failureCode: 'F4',
  wcag: '2.1.1 Keyboard / 2.5.7 Dragging Movements (informative)',
  selector: '[onmouseover], [onmouseenter], [draggable="true"]',
  matches(node: Element): boolean {
    const isDraggable = attribute(node, 'draggable') === 'true';
    const isHoverOnly = node.hasAttribute('onmouseover') || node.hasAttribute('onmouseenter');
    const hasClickPath =
      node.hasAttribute('onclick') ||
      node.hasAttribute('onfocus') ||
      node.hasAttribute('href') ||
      node.hasAttribute('tabindex');
    if (isHoverOnly && !hasClickPath) return true;
    return isDraggable && !node.hasAttribute('tabindex');
  },
  evaluate(node: Element) {
    this.data({ kind: attribute(node, 'draggable') === 'true' ? 'drag' : 'hover' });
    // An alternative path, if one exists, is in JavaScript or CSS.
    return undefined;
  },
  messages: {
    incomplete:
      'This element looks operable only by a pointer gesture (hover/drag) with no obvious click or keyboard path: confirm an agent can perform the action without it.',
  },
  rationale:
    'Measured computer-use agents rarely hover-to-reveal or drag-and-drop; they click and read the DOM. Menus gated on :hover and actions reachable only by dragging are therefore often unreachable to an agent unless a single-pointer or keyboard alternative exists.',
  remediation:
    'Make hover-revealed content also open on click and keyboard focus (focus-within), with a focusable trigger and aria-expanded. For drag actions, provide a single-pointer alternative (buttons to move or reorder, a file picker for uploads) per WCAG 2.5.7.',
  references: [
    'https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html',
    'https://arxiv.org/abs/2602.09310',
  ],
});
