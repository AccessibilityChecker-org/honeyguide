import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { describeResponse } from '../../analysis/responses.js';

const JS_REDIRECT = /(?:window\.|document\.)?location(?:\.href)?\s*=|location\.replace\s*\(/i;

const STUB_TEXT_LIMIT = 300;

function redirectHygiene(context: ScanContext): CheckResult {
  const { page } = context;
  if (!page.ok) {
    return {
      status: 'na',
      evidence: `${describeResponse(page)}, so this check does not apply`,
    };
  }

  const metaRefresh = context.document
    .elements('meta')
    .some((element) => (element.attr('http-equiv') ?? '').toLowerCase() === 'refresh');
  if (metaRefresh) {
    return {
      status: 'fail',
      evidence: `${page.url} redirects with a meta refresh tag, which a client that is not a browser does not follow`,
    };
  }

  // A small page with links or a search form is minimal, not a redirect stub.
  const tiny = context.text.length < STUB_TEXT_LIMIT;
  const hasAffordances = context.document.links().length > 0 || context.document.has('form');
  const scripts = context.document.inlineScriptBodies().join('\n');
  if (tiny && !hasAffordances && JS_REDIRECT.test(scripts)) {
    return {
      status: 'fail',
      evidence: `${page.url} has almost no text and redirects with JavaScript, which a client without JavaScript does not follow`,
    };
  }
  return {
    status: 'pass',
    evidence: `${page.url} has no meta refresh tag and is not a page that only redirects with JavaScript`,
  };
}

export const redirectHygieneCheck: CheckDefinition<'redirect-hygiene'> = {
  id: 'redirect-hygiene',
  name: 'No stub redirects',
  category: 'discovery',
  bucket: 'core',
  weight: 3,
  audiences: ['browser_agent_usability'],
  remediation:
    'Use an HTTP redirect (301 or 302), and not a meta refresh or a script that sets location. A client that does not run JavaScript stays on the page with the script.',
  run: redirectHygiene,
};
