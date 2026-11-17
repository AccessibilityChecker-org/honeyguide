import type { HttpResponse } from '../../../net/http-client.js';
import type { CheckDefinition, CheckResult, ScanContext, TrustPageKind } from '../../scan-types.js';
import { describeMissing } from '../../analysis/responses.js';

function trustPages(context: ScanContext): CheckResult {
  const pages: readonly (readonly [TrustPageKind, HttpResponse])[] = [
    ['about', context.about],
    ['contact', context.contact],
    ['privacy', context.privacy],
  ];

  const good = pages.filter(([name]) => context.trustPagesVerified[name]);
  const missing = pages.filter(([name]) => !context.trustPagesVerified[name]);

  const found = good.map(([name, response]) => `${name} (${response.url})`).join(', ');
  const tried = missing
    .map(([name, response]) => `${name} (${describeMissing(response, 'a page of its own')})`)
    .join(', ');
  if (good.length === 3) {
    return {
      status: 'pass',
      evidence: `the about, contact and privacy pages each have content of their own: ${found}`,
    };
  }
  if (good.length >= 1) {
    return {
      status: 'partial',
      evidence: `the scanner found a page with content of its own for: ${found}. It found no page for: ${tried}`,
    };
  }
  const { notFound } = context;
  const fallbackNote = notFound.ok
    ? `. ${notFound.requestedUrl}, a path that does not exist, answered HTTP ${notFound.status}`
    : '';
  return {
    status: 'fail',
    evidence: `the scanner found no about, contact or privacy page with content of its own: ${tried}${fallbackNote}`,
  };
}

export const trustPagesCheck: CheckDefinition<'trust-pages'> = {
  id: 'trust-pages',
  name: 'Trust anchor pages',
  category: 'machine-content',
  bucket: 'extended',
  weight: 2,
  audiences: [],
  remediation:
    'Publish an about page, a contact page and a privacy page, each with content of its own. Link to them from the homepage. A machine follows those links, or requests /about, /contact and /privacy, when it decides if a business is real.',
  run: trustPages,
};
