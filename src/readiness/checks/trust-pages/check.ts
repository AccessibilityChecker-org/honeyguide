import type { HttpResponse } from '../../../net/http-client.js';
import type { CheckDefinition, CheckResult, ScanContext, TrustPageKind } from '../../types.js';
import { describeMissing } from '../../analysis/responses.js';

function trustPages(context: ScanContext): CheckResult {
  // A read of a response that the scan did not send marks the check unmeasured, so the check reads
  // all the responses that it uses.
  const { notFound } = context;
  const pages: readonly (readonly [TrustPageKind, HttpResponse])[] = [
    ['about', context.about],
    ['contact', context.contact],
    ['privacy', context.privacy],
  ];

  const good = pages.filter(([name]) => context.trustPagesVerified[name]).map(([name]) => name);
  const missing = pages.map(([name]) => name).filter((name) => !good.includes(name));

  const urlOf = (name: TrustPageKind): string =>
    pages.find(([kind]) => kind === name)?.[1].url ?? name;
  const found = good.map((name) => `${name} (${urlOf(name)})`).join(', ');
  const tried = (name: TrustPageKind): string => {
    const response = pages.find(([kind]) => kind === name)?.[1];
    return response === undefined
      ? name
      : `${name} (${describeMissing(response, 'a page of its own')})`;
  };
  if (good.length === 3) {
    return {
      status: 'pass',
      evidence: `the about, contact and privacy pages each have content of their own: ${found}`,
    };
  }
  if (good.length >= 1) {
    return {
      status: 'partial',
      evidence: `the scanner found a page with content of its own for: ${found}. It found no page for: ${missing.map(tried).join(', ')}`,
    };
  }
  const fallbackNote = notFound.ok
    ? `. ${notFound.requestedUrl}, a path that does not exist, answered HTTP ${notFound.status}`
    : '';
  return {
    status: 'fail',
    evidence: `the scanner found no about, contact or privacy page with content of its own: ${missing.map(tried).join(', ')}${fallbackNote}`,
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
    'Publish an about page, a contact page and a privacy page, each with content of its own, and link to them from the homepage. A machine follows those links, or requests /about, /contact and /privacy, when it decides if a business is real.',
  run: trustPages,
};
