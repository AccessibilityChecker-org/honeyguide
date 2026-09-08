/**
 * Security and trust checks: the transport signals agents use to judge whether
 * an origin is safe to read from and transact with.
 */

import type { CheckDefinition, CheckResult, ScanContext } from '../types.js';

function httpsTransport(context: ScanContext): CheckResult {
  const isHttps = context.origin.startsWith('https:');
  const hasHsts = context.home.headers.has('strict-transport-security');
  if (isHttps && hasHsts) return { status: 'pass', evidence: 'HTTPS with HSTS' };
  if (isHttps) {
    return { status: 'partial', evidence: 'HTTPS but no Strict-Transport-Security header' };
  }
  return { status: 'fail', evidence: 'not served over HTTPS' };
}

function securityHeaders(context: ScanContext): CheckResult {
  const headers = context.home.headers;
  const contentSecurityPolicy = headers.text('content-security-policy');
  const present = [
    contentSecurityPolicy !== '' || headers.has('content-security-policy-report-only')
      ? 'CSP'
      : null,
    headers.has('x-content-type-options') ? 'XCTO' : null,
    headers.has('x-frame-options') || contentSecurityPolicy.includes('frame-ancestors')
      ? 'frame'
      : null,
    headers.has('referrer-policy') ? 'referrer' : null,
  ].filter((name): name is string => name !== null);

  if (present.length >= 3) {
    return { status: 'pass', evidence: `present: ${present.join(', ')}` };
  }
  if (present.length >= 1) {
    return {
      status: 'partial',
      evidence: `present: ${present.join(', ')} (${4 - present.length} missing)`,
    };
  }
  return {
    status: 'fail',
    evidence: 'none of CSP / X-Content-Type-Options / frame protection / Referrer-Policy present',
  };
}

export const securityChecks: readonly CheckDefinition[] = [
  {
    id: 'https-transport',
    name: 'HTTPS with HSTS',
    category: 'security',
    bucket: 'core',
    weight: 4,
    remediation:
      'Serve over HTTPS and send Strict-Transport-Security. Agents deprioritise or refuse plaintext origins.',
    run: httpsTransport,
  },
  {
    id: 'security-headers',
    name: 'Security headers',
    category: 'security',
    bucket: 'core',
    weight: 4,
    remediation:
      'Add Content-Security-Policy, X-Content-Type-Options: nosniff, a frame-protection policy, and Referrer-Policy. Agents use these to judge whether an origin is safe to transact with.',
    run: securityHeaders,
  },
];
