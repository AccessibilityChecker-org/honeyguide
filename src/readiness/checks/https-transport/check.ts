import type { CheckDefinition, CheckResult, ScanContext } from '../../types.js';
import { finalUrl } from '../shared.js';

/**
 * `max-age=0` removes an HSTS policy, so the header alone is not a pass.
 *
 * @see https://www.rfc-editor.org/rfc/rfc6797.html#section-6.1.1
 */
function hstsMaxAge(headerValue: string): number | null {
  // RFC 6797 §6.1: a directive name that occurs twice makes the header invalid. §8.1: of two HSTS
  // headers, which arrive joined with a comma, the user agent uses the first.
  const first = headerValue.split(',')[0] ?? '';
  const directives = first.split(';').map((part) => part.trim());
  const maxAges = directives.filter((directive) => /^max-age\s*=/i.test(directive));
  if (maxAges.length !== 1) return null;
  const match = /^max-age\s*=\s*(?:"(\d+)"|(\d+))\s*$/i.exec(maxAges[0] ?? '');
  if (match === null) return null;
  const seconds = Number.parseInt(match[1] ?? match[2] ?? '', 10);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

function httpsTransport(context: ScanContext): CheckResult {
  // An HTTPS URL that redirects to HTTP is not an HTTPS site.
  const landed = finalUrl(context);
  const servedOverHttps = landed.startsWith('https:');
  if (!servedOverHttps) {
    const downgraded = context.origin.startsWith('https:');
    return {
      status: 'fail',
      evidence: downgraded
        ? `the request for ${context.origin} ended at ${landed}, which does not use HTTPS`
        : `${landed} does not use HTTPS`,
    };
  }

  const header = context.page.headers.text('strict-transport-security');
  if (header === '') {
    return {
      status: 'partial',
      evidence: `${landed} uses HTTPS and sends no Strict-Transport-Security header`,
    };
  }
  const maxAge = hstsMaxAge(header);
  if (maxAge === null) {
    return {
      status: 'partial',
      evidence: `${landed} uses HTTPS, and its Strict-Transport-Security header has no valid max-age ("${header.slice(0, 60)}")`,
    };
  }
  if (maxAge === 0) {
    return {
      status: 'partial',
      evidence: `${landed} uses HTTPS, and its Strict-Transport-Security header has max-age=0, which turns the policy off`,
    };
  }
  return {
    status: 'pass',
    evidence: `${landed} uses HTTPS and sends Strict-Transport-Security with max-age=${maxAge}`,
  };
}

export const httpsTransportCheck: CheckDefinition<'https-transport'> = {
  id: 'https-transport',
  name: 'HTTPS with HSTS',
  category: 'security',
  bucket: 'core',
  weight: 4,
  audiences: [],
  remediation:
    'Use HTTPS and send Strict-Transport-Security. Agents rate a site without HTTPS lower, or refuse it.',
  run: httpsTransport,
};
