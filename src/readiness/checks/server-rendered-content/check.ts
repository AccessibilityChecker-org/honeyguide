import type { HtmlDocument } from '../../../html/document.js';
import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { describeResponse } from '../../analysis/responses.js';

/** The text of a page with content: an H1 then gives a pass. */
const FULL_PAGE_CHARS = 500;

/** Less text than this, and the scanner looks for a JavaScript app that fills the page. */
const THIN_PAGE_CHARS = 200;

const SPA_ROOT_IDS: ReadonlySet<string> = new Set(['root', 'app', '__next', '__nuxt']);

function hasSpaMountPoint(document: HtmlDocument): boolean {
  for (const element of document.allElements()) {
    if (element.tagName !== 'div' && element.tagName !== 'main') continue;
    const id = element.attr('id');
    if (id !== undefined && SPA_ROOT_IDS.has(id)) return true;
  }
  return false;
}

function serverRenderedContent(context: ScanContext): CheckResult {
  const { page } = context;
  if (!page.ok) {
    return { status: 'fail', evidence: `${describeResponse(page)}, so the scanner got no page` };
  }

  const length = context.text.length;
  const hasH1 = context.headings.some((heading) => heading.level === 1);
  const missingH1 = hasH1 ? '' : ' and no H1';
  if (length >= FULL_PAGE_CHARS && hasH1) {
    return {
      status: 'pass',
      evidence: `${page.url} has ${length} characters of text and an H1 in its HTML`,
    };
  }
  if (length >= FULL_PAGE_CHARS) {
    return {
      status: 'partial',
      evidence: `${page.url} has ${length} characters of text and no H1 in its HTML`,
    };
  }
  if (length >= THIN_PAGE_CHARS) {
    return {
      status: 'partial',
      evidence: `${page.url} has only ${length} characters of text${missingH1} in its HTML`,
    };
  }
  // A short page with no app shell and no scripts is thin, not a client-rendering failure, and the
  // readable floor applies to it.
  const spaRoot = hasSpaMountPoint(context.document);
  const hasScripts = context.document.has('script');
  if (spaRoot || hasScripts) {
    const cause = spaRoot
      ? 'The page has an empty element that a JavaScript app fills.'
      : 'The page loads scripts, so the content can come from JavaScript.';
    return {
      status: 'fail',
      evidence: `${page.url} has ${length} characters of text in its HTML. ${cause}`,
    };
  }
  return {
    status: 'partial',
    evidence: `${page.url} has only ${length} characters of text${missingH1} in its HTML, and loads no script`,
  };
}

export const serverRenderedContentCheck: CheckDefinition<'server-rendered-content'> = {
  id: 'server-rendered-content',
  name: 'Content without JavaScript',
  category: 'content',
  bucket: 'core',
  weight: 13,
  audiences: ['browser_agent_usability'],
  remediation:
    'The HTML that your server sends does not have the content of the page. Make sure that the first response has the main content and an H1. If the content now comes from JavaScript, render it on the server or at build time. If the page has little text, add the information that an agent needs to the markup.',
  run: serverRenderedContent,
};
