import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import { visibleTextLength } from '../dom-utils.js';

/**
 * Page level: the HTML is an empty single-page-app shell, so an agent that runs no JavaScript gets
 * an almost empty document. Browser agents run JavaScript, so the result is needs-review. Run this
 * rule against the raw server HTML.
 */
const SPA_ROOT_IDS = ['root', 'app', '__next', '__nuxt', 'gatsby-focus-wrapper'];
const RICH_CONTENT_CHARS = 1000;
const SPARSE_CONTENT_CHARS = 400;
const SPARSE_ELEMENT_COUNT = 40;

function hasSpaMountPoint(doc: Document): boolean {
  if (SPA_ROOT_IDS.some((id) => doc.getElementById(id) !== null)) return true;
  return doc.querySelector('[data-reactroot], #__next, #__nuxt') !== null;
}

export const clientRenderedShell = defineRule({
  id: 'client-rendered-shell',
  name: 'Client-rendered shell (invisible to non-JS agents)',
  agentImpact: AGENT_IMPACT.SERIOUS,
  selector: 'html',
  includeHidden: true,
  matches(): boolean {
    return true;
  },
  evaluate(node: Element) {
    const doc = node.ownerDocument;
    const textLength = visibleTextLength(doc);
    const elementCount = doc.body === null ? 0 : doc.body.querySelectorAll('*').length;
    const spaRoot = hasSpaMountPoint(doc);
    this.data({ textLength, hasSpaRoot: spaRoot, elementCount });

    if (textLength >= RICH_CONTENT_CHARS) return true;
    // A page with little content, with or without SPA markers, needs a review.
    if (textLength < SPARSE_CONTENT_CHARS) return undefined;
    if (spaRoot && elementCount < SPARSE_ELEMENT_COUNT) return undefined;
    return true;
  },
  messages: {
    pass: 'The delivered HTML carries content without JavaScript.',
    incomplete:
      'The delivered HTML is nearly empty (likely client-side rendered). Non-JS agents and crawlers will see no content: verify server-side rendering or prerendering.',
  },
  rationale:
    'Fetch-based agents and many crawlers do not run JavaScript. A single-page-app shell that renders content only after hydration serves them an empty page: no products, prices or copy. Browser-based agents fare better, so this is flagged for review rather than failed outright.',
  remediation:
    'Server-side render or prerender the content, price and structured data so the initial HTML is meaningful without client JavaScript. Test by fetching the page with JavaScript disabled.',
  references: [
    'https://developers.google.com/search/docs/crawling-indexing/javascript/javascript-seo-basics',
  ],
});
