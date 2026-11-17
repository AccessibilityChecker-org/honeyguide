import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { isChallengePage } from '../../bot-protection.js';

/** The least text of a sampled page that renders its content in the HTML. */
const RENDERED_PAGE_CHARS = 300;

function interiorPagesRender(context: ScanContext): CheckResult {
  const pages = context.interiorPages;
  if (pages.length === 0) {
    return {
      status: 'na',
      evidence: `${context.originHome.url} has no link to another page of the site, so this check does not apply`,
    };
  }

  const verdicts = pages.map((page) => ({
    url: page.url,
    rendered:
      page.response.ok &&
      !isChallengePage(page.response.body) &&
      page.document.text.length >= RENDERED_PAGE_CHARS,
  }));
  const good = verdicts.filter((verdict) => verdict.rendered);
  const urls = verdicts.map((verdict) => verdict.url).join(', ');

  if (good.length === verdicts.length) {
    return {
      status: 'pass',
      evidence: `each of the ${verdicts.length} sampled pages has its text in the HTML: ${urls}`,
    };
  }
  const bad = verdicts
    .filter((verdict) => !verdict.rendered)
    .map((verdict) => verdict.url)
    .join(', ');
  if (good.length > 0) {
    return {
      status: 'partial',
      evidence: `${good.length} of ${verdicts.length} sampled pages have their text in the HTML. These pages have little text or gave an error: ${bad}`,
    };
  }
  return {
    status: 'fail',
    evidence: `none of the ${verdicts.length} sampled pages has its text in the HTML: ${bad}`,
  };
}

export const interiorPagesRenderCheck: CheckDefinition<'interior-pages-render'> = {
  id: 'interior-pages-render',
  name: 'Interior pages are server-rendered',
  category: 'content',
  bucket: 'extended',
  weight: 2,
  audiences: ['browser_agent_usability'],
  remediation:
    'Render the other pages on the server too, and not only the homepage. When only the homepage has its content in the HTML, an agent gets an empty page after the first link.',
  run: interiorPagesRender,
};
