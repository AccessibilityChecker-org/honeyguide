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
});
