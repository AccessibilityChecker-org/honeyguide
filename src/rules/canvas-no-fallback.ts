import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import { attribute, explicitRole } from '../dom-utils.js';

/**
 * F6: a large `<canvas>` with no DOM or ARIA fallback, which an agent that reads the DOM cannot
 * see. Static analysis cannot tell a meaningful canvas from a decorative one, so the result is
 * needs-review. A canvas marked decorative passes.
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
 * The size of a canvas: its attributes, then its inline style, then the HTML default. Chart.js and
 * D3 put no `width` or `height` in the server HTML, and the default (300x150) is above the
 * threshold of the rule.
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
    if (hasFallbackContent) return true; // fallback content in the sub-DOM: operable
    if (hasName) return true; // named, so a static reader can perceive it
    return undefined; // no label and no fallback: needs review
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
