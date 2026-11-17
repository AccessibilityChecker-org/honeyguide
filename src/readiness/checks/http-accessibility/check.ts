import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { describeResponse } from '../../analysis/responses.js';

function httpAccessibility(context: ScanContext): CheckResult {
  const { page } = context;
  if (!page.ok) {
    const detail = page.failure === null ? '' : `: ${page.failure.message}`;
    return { status: 'fail', evidence: `${describeResponse(page)}${detail}` };
  }
  const contentType = page.headers.text('content-type');
  // `page.ok` is each 2xx, so the evidence gives the real status.
  if (!contentType.includes('html')) {
    return {
      status: 'partial',
      evidence: `${page.url} answered HTTP ${page.status} with the Content-Type "${contentType}", which is not HTML`,
    };
  }
  return {
    status: 'pass',
    evidence: `${page.url} answered HTTP ${page.status} with the Content-Type ${contentType}`,
  };
}

export const httpAccessibilityCheck: CheckDefinition<'http-accessibility'> = {
  id: 'http-accessibility',
  name: 'Site reachable over plain HTTP',
  category: 'discovery',
  bucket: 'core',
  weight: 7,
  audiences: ['ai_search_visibility'],
  remediation:
    'Answer a plain request for the homepage with HTTP 200 and Content-Type text/html. An agent cannot continue after a challenge page or a status 403 on the homepage.',
  run: httpAccessibility,
};
