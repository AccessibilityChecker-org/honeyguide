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
