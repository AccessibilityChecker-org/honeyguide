import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { scanRoutes } from '../../../../test/support/readiness.js';

describe('readiness: security headers', () => {
  async function headerCheck(headers: Record<string, string>): Promise<string> {
    const home = `<html lang="en"><head><title>Site</title></head><body><main><h1>Site</h1>
      <p>${'Server-rendered copy. '.repeat(30)}</p></main></body></html>`;
    const report = await scanRoutes(
      'https://headers.example',
      { '/': { headers: { 'content-type': 'text/html', ...headers }, chunks: [home] } },
      { uaProbes: false },
    );
    const check = report.checks.find((entry) => entry.id === 'security-headers');
    return `${check?.status ?? 'missing'}: ${check?.evidence ?? ''}`;
  }

  const NONE =
    'fail: https://headers.example sends none of the 4 security headers with a value that has an effect: ' +
    'Content-Security-Policy, X-Content-Type-Options, a frame policy, Referrer-Policy';

  it('names each header whose value has no effect', async () => {
    assert.equal(await headerCheck({}), NONE);
    assert.equal(
      await headerCheck({
        'content-security-policy-report-only': "default-src 'self'",
        'x-content-type-options': 'sniff',
        'x-frame-options': 'allow-all',
        'referrer-policy': 'sometimes',
      }),
      `${NONE}. Without effect: Content-Security-Policy is report-only, X-Content-Type-Options is "sniff", ` +
        'X-Frame-Options is "allow-all", Referrer-Policy is "sometimes"',
    );
    assert.equal(
      await headerCheck({
        'content-security-policy': 'upgrade-insecure-requests; report-uri /csp',
      }),
      `${NONE}. Without effect: Content-Security-Policy restricts no resource type`,
    );
    assert.equal(
      await headerCheck({ 'x-content-type-options': 'n'.repeat(40) }),
      `${NONE}. Without effect: X-Content-Type-Options is "${'n'.repeat(30)}"`,
    );
  });

  it('gives partial for one or two headers with an effect, and pass for three', async () => {
    const sent = 'https://headers.example sends';
    assert.equal(
      await headerCheck({ 'x-content-type-options': 'nosniff' }),
      `partial: ${sent} 1 of the 4 security headers: X-Content-Type-Options`,
    );
    assert.equal(
      await headerCheck({ 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }),
      `partial: ${sent} 2 of the 4 security headers: X-Content-Type-Options, Referrer-Policy`,
    );
    assert.equal(
      await headerCheck({
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'content-security-policy-report-only': "default-src 'self'",
      }),
      `pass: ${sent} 3 of the 4 security headers: X-Content-Type-Options, a frame policy, Referrer-Policy. ` +
        'Without effect: Content-Security-Policy is report-only',
    );
  });

  it('counts a policy with a directive that needs no source list', async () => {
    assert.match(
      await headerCheck({ 'content-security-policy': 'sandbox' }),
      /^partial: .* 1 of the 4/,
    );
  });

  it('reads two Content-Security-Policy headers as two policies', async () => {
    // Duplicate headers arrive joined as "policy-a, policy-b", for example when a CDN adds a policy
    // to that of the application. A split on ";" alone would merge the last directive of one policy
    // with the first of the next, and lose a real frame rule.
    const one = await headerCheck({
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
    });
    const two = await headerCheck({
      'content-security-policy': "default-src 'self', frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
    });
    assert.match(one, /frame/);
    assert.match(two, /frame/, `two headers lost the frame rule: ${two}`);
  });

  it('does not count a frame-ancestors source list that permits every origin', async () => {
    // `frame-ancestors https:` allows each https origin to frame the page, which is the same as
    // `*`.
    for (const value of [
      'frame-ancestors *',
      'frame-ancestors https:',
      'frame-ancestors http: https:',
    ]) {
      const result = await headerCheck({ 'content-security-policy': value });
      assert.doesNotMatch(result, /present:.*frame/, `${value} counted as frame protection`);
    }
    const real = await headerCheck({ 'content-security-policy': "frame-ancestors 'self'" });
    assert.match(real, /frame/);
  });

  it('does not count a CSP that enforces nothing', async () => {
    // A header protects only when the browser enforces its value. `frame-ancestors *` permits each
    // origin to frame the page, so it counts neither as a CSP nor as frame protection.
    assert.match(await headerCheck({}), /^fail/);
    assert.match(await headerCheck({ 'content-security-policy': 'frame-ancestors *' }), /^fail/);
    assert.match(await headerCheck({ 'content-security-policy': 'report-uri /csp' }), /^fail/);

    // A policy that restricts something counts, and so does a real frame rule.
    assert.doesNotMatch(
      await headerCheck({ 'content-security-policy': "default-src 'self'" }),
      /^fail/,
    );
    const framed = await headerCheck({ 'content-security-policy': "frame-ancestors 'self'" });
    assert.doesNotMatch(framed, /^fail/);
    assert.match(framed, /frame/);
  });
});
