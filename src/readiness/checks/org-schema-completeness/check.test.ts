import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { RICH_HOME, GOOD_ROUTES } from '../../../../test/support/fixtures.js';
import { scanRoutes } from '../../../../test/support/readiness.js';

describe('Organization schema fields are typed', () => {
  async function organization(node: Record<string, unknown>): Promise<string> {
    const home = RICH_HOME.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '') // drop the fixture's own
      .replace(
        '</head>',
        `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Organization', ...node })}</script></head>`,
      );
    const report = await scanRoutes(
      'https://o.example',
      { ...GOOD_ROUTES, '/': { headers: { 'content-type': 'text/html' }, chunks: [home] } },
      { uaProbes: false },
    );
    const check = report.checks.find((entry) => entry.id === 'org-schema-completeness');
    return `${check?.status ?? 'missing'}: ${check?.evidence ?? ''}`;
  }

  it('does not credit a field of the wrong type', async () => {
    const good = {
      name: 'Acme',
      url: 'https://o.example',
      sameAs: ['https://x.com/acme'],
      contactPoint: { telephone: '+1' },
      address: { streetAddress: '1 Main' },
    };
    assert.match(await organization(good), /^pass/);
    const wrong = {
      name: 42,
      url: 'https://o.example',
      sameAs: { not: 'a list' },
      contactPoint: 'call us',
      address: 7,
    };
    const result = await organization(wrong);
    assert.doesNotMatch(result, /^pass/);
    assert.match(result, /Missing: name/);
  });
});
