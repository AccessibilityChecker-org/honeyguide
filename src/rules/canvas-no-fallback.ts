import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import { attribute, explicitRole } from '../dom-utils.js';

/**
 * F6: a substantial `<canvas>` with no DOM or ARIA fallback. Canvas pixels are
 * opaque to the accessibility tree, so a DOM-reading agent perceives nothing
 * and must fall back to slow, unreliable vision.
 *
 * Whether a canvas is meaningful (a chart, a seat map, a game) or purely
 * decorative (a hero background) cannot be told statically, and decorative
 * canvases are common, so a large unlabelled canvas is reported as
 * NEEDS-REVIEW. Canvases explicitly marked decorative pass.
 */
const MEANINGFUL_AREA = 40_000;

function pixelAttribute(node: Element, name: string): number {
  const parsed = Number.parseInt(attribute(node, name), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** The HTML default canvas size, which is already above `MEANINGFUL_AREA`. */
const DEFAULT_CANVAS_WIDTH = 300;
const DEFAULT_CANVAS_HEIGHT = 150;

/**
 * A canvas's size, from its attributes, then its inline style, then the spec
 * default.
 *
 * Reading the attributes alone treated an absent dimension as 0, so the rule
 * reported `inapplicable` for the dominant real pattern: Chart.js, D3 and
 * anything sized by CSS or script ship no `width`/`height` in the server HTML
 * this scanner reads. The spec default is 300x150 = 45,000, above the rule's
 * own threshold, so "no attributes" means "big enough to matter", not "empty".
 */
function canvasSize(node: Element): { width: number; height: number } {
  const style = attribute(node, 'style');
  const fromStyle = (property: string): number => {
    const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*(\\d+(?:\\.\\d+)?)\\s*px`, 'i').exec(
      style,
    );
    return match === null ? 0 : Math.round(Number(match[1]));
  };
  return {
    width: pixelAttribute(node, 'width') || fromStyle('width') || DEFAULT_CANVAS_WIDTH,
    height: pixelAttribute(node, 'height') || fromStyle('height') || DEFAULT_CANVAS_HEIGHT,
  };
}

export const canvasNoFallback = defineRule({
  id: 'canvas-no-fallback',
  name: 'Canvas without agent fallback',
  agentImpact: AGENT_IMPACT.MODERATE,
  failureCode: 'F6',
  wcag: '1.1.1 Non-text Content (informative)',
  selector: 'canvas',
  matches(node: Element): boolean {
    if (attribute(node, 'aria-hidden') === 'true') return false;
    const role = explicitRole(node);
    if (role === 'presentation' || role === 'none') return false;
    const { width, height } = canvasSize(node);
    return width * height >= MEANINGFUL_AREA || (width >= 200 && height >= 100);
  },
  evaluate(node: Element) {
    const hasFallbackContent =
      (node.textContent ?? '').trim().length > 0 || node.children.length > 0;
    const hasName = node.hasAttribute('aria-label') || node.hasAttribute('aria-labelledby');
    this.data({ hasFallbackContent, hasName });
    if (hasFallbackContent) return true; // sub-DOM fallback present: operable
    if (hasName) return true; // at least named for static perception
    return undefined; // unlabelled and no fallback: needs review
  },
  messages: {
    incomplete:
      'This canvas has no DOM/ARIA fallback. If it carries meaning or interaction, a DOM-reading agent cannot perceive it: add fallback content or a label.',
  },
  rationale:
    'The accessibility tree cannot represent canvas pixels. Any meaning or interaction rendered only to canvas is invisible to a DOM-reading agent, which must fall back to vision. Because decorative canvases are common and indistinguishable statically, Honeyguide flags large unlabelled canvases for review rather than failing them.',
  remediation:
    'If the canvas is decorative, mark it aria-hidden="true" or role="presentation". If it carries content or controls, provide fallback DOM inside the <canvas> (real elements mirroring it) or render controls as actual DOM; at minimum add an accessible name and description.',
  references: [
    'https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API/Tutorial/Hit_regions_and_accessibility',
  ],
});
