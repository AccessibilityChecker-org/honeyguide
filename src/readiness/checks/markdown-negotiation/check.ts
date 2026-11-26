import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { describeAnswer } from '../../analysis/responses.js';

/**
 * Does `Vary` list the `Accept` field itself? A substring test also matches `Accept-Encoding`.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9110.html#section-12.5.5
 */
function variesOnAccept(varyHeader: string): boolean {
  return varyHeader
    .split(',')
    .map((field) => field.trim().toLowerCase())
    .some((field) => field === 'accept' || field === '*');
}

function markdownNegotiation(context: ScanContext): CheckResult {
  const response = context.markdown;
  const contentType = response.headers.text('content-type');
  const request = `${response.requestedUrl} with Accept: text/markdown`;

  if (!response.ok) {
    return { status: 'fail', evidence: `${request} ${describeAnswer(response)}` };
  }
  if (!/text\/(?:markdown|plain)/.test(contentType)) {
    const observed = contentType === '' ? 'no Content-Type' : `the Content-Type ${contentType}`;
    return {
      status: 'fail',
      evidence: `${request} answered HTTP ${response.status} with ${observed}, which is not Markdown`,
    };
  }
  if (variesOnAccept(response.headers.text('vary'))) {
    return {
      status: 'pass',
      evidence: `${request} answered with the Content-Type ${contentType} and Vary: Accept`,
    };
  }
  // The site serves Markdown here, so the generic heading ("agents get HTML") would be wrong.
  return {
    status: 'partial',
    evidence: `${request} answered with the Content-Type ${contentType}. The Vary header does not name Accept, so a cache can give a client the wrong variant.`,
    problem:
      'The site sends Markdown, but without Vary: Accept a cache can give agents the HTML variant',
  };
}

export const markdownNegotiationCheck: CheckDefinition<'markdown-negotiation'> = {
  id: 'markdown-negotiation',
  name: 'Markdown content negotiation',
  category: 'machine-content',
  bucket: 'extended',
  weight: 2,
  audiences: ['ai_search_visibility'],
  remediation:
    'Answer a request with `Accept: text/markdown` with a Markdown version of the page, and send `Vary: Accept`. Markdown costs an agent approximately one tenth of the tokens of HTML.',
  run: markdownNegotiation,
};
