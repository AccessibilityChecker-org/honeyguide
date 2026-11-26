import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { RICH_HOME } from '../../../../test/support/fixtures.js';
import { scanRoutes } from '../../../../test/support/readiness.js';

describe('security headers with present but meaningless values', () => {
  async function hsts(value: string): Promise<string> {
    const report = await scanRoutes(
      'https://h.example',
      {
        '/': {
          headers: { 'content-type': 'text/html', 'strict-transport-security': value },
          chunks: [RICH_HOME],
        },
      },
      { uaProbes: false },
    );
    const check = report.checks.find((entry) => entry.id === 'https-transport');
    return `${check?.status ?? 'missing'}: ${check?.evidence ?? ''}`;
  }

  it('does not credit a malformed HSTS header', async () => {
    assert.match(await hsts('max-age=31536000'), /^pass/);
    assert.match(await hsts('max-age="31536000"; includeSubDomains'), /^pass/);
    // Duplicate directive: invalid per RFC 6797 §6.1, and ignored by browsers.
    assert.match(await hsts('max-age=abc; max-age=31536000'), /^partial/);
    assert.match(await hsts('max-age=1e9'), /^partial/);
    assert.match(await hsts('max-age=; includeSubDomains'), /^partial/);
    assert.match(await hsts('includeSubDomains'), /^partial/);
    // Two HSTS headers arrive joined with a comma; the first is the one a UA
    // honours. Reading the pair as one header called it "no valid max-age".
    assert.match(await hsts('max-age=31536000, max-age=31536000'), /^pass/);
    assert.match(await hsts('max-age=31536000; includeSubDomains, max-age=600'), /^pass/);
  });

  it('gives the reason for each HSTS header that does not get the full result', async () => {
    assert.equal(
      await hsts('MAX-AGE = 600 ; preload'),
      'pass: https://h.example uses HTTPS and sends Strict-Transport-Security with max-age=600',
    );
    assert.equal(
      await hsts('max-age=0'),
      'partial: https://h.example uses HTTPS, and its Strict-Transport-Security header has max-age=0, which turns the policy off',
    );
    // A number that JavaScript cannot hold as an exact integer.
    assert.equal(
      await hsts('max-age=99999999999999999999'),
      'partial: https://h.example uses HTTPS, and its Strict-Transport-Security header has no valid max-age ("max-age=99999999999999999999")',
    );
    assert.equal(
      await hsts(`includeSubDomains; ${'x'.repeat(80)}`),
      `partial: https://h.example uses HTTPS, and its Strict-Transport-Security header has no valid max-age ("includeSubDomains; ${'x'.repeat(41)}")`,
    );
  });

  it('fails a site that does not use HTTPS, also when it sends an HSTS header', async () => {
    const report = await scanRoutes(
      'http://h.example',
      {
        '/': {
          headers: { 'content-type': 'text/html', 'strict-transport-security': 'max-age=600' },
          chunks: [RICH_HOME],
        },
      },
      { uaProbes: false },
    );
    const check = report.checks.find((entry) => entry.id === 'https-transport');
    assert.deepEqual(
      [check?.status, check?.evidence],
      ['fail', 'http://h.example does not use HTTPS'],
    );
  });

  it('gives partial for HTTPS without an HSTS header', async () => {
    const report = await scanRoutes(
      'https://h.example',
      { '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] } },
      { uaProbes: false },
    );
    const check = report.checks.find((entry) => entry.id === 'https-transport');
    assert.deepEqual(
      [check?.status, check?.evidence],
      ['partial', 'https://h.example uses HTTPS and sends no Strict-Transport-Security header'],
    );
  });
});
