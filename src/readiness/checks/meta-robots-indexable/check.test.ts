import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { scanRoutes } from '../../../../test/support/readiness.js';

describe('readiness: robots directives', () => {
  it('does not read a crawler-scoped X-Robots-Tag as site-wide', async () => {
    const home = `<html lang="en"><head><title>S</title></head><body><main><h1>S</h1>
      <p>${'Copy. '.repeat(40)}</p></main></body></html>`;
    const status = async (header: string): Promise<string> => {
      const report = await scanRoutes(
        'https://r.example',
        {
          '/': { headers: { 'content-type': 'text/html', 'x-robots-tag': header }, chunks: [home] },
        },
        { uaProbes: false },
      );
      return (
        report.checks.find((check) => check.id === 'meta-robots-indexable')?.status ?? 'missing'
      );
    };

    assert.equal(await status('noindex, nofollow'), 'fail', 'site-wide still fails');

    // A scope applies only to the directive next to it. Duplicate headers arrive joined as "value,
    // value", so a scope that continued would let the `googlebot: notranslate` of a CDN hide the
    // site-wide `noindex` of the application. Both orders must fail.
    assert.equal(await status('noindex, googlebot: notranslate'), 'fail');
    assert.equal(await status('googlebot: notranslate, noindex'), 'fail');

    // The cost of stopping at the token: a later directive in a genuinely
    // scoped header reads as site-wide. That is half a check, in the
    // conservative direction, rather than a hidden barrier.
    assert.equal(await status('googlebot: noindex, nofollow'), 'partial');
    assert.equal(await status('googlebot: noindex'), 'pass');

    // Scoped to a search crawler, an assistant agent, or to everyone, it counts.
    assert.equal(await status('claude-user: noindex'), 'fail');
    assert.equal(await status('oai-searchbot: noindex'), 'fail');
    assert.equal(await status('*: noindex'), 'fail');
    // Scoped to a training crawler, it does not count.
    assert.equal(await status('gptbot: noindex'), 'pass');
    // A directive argument is still not a directive.
    assert.equal(await status('max-snippet:-1, max-image-preview:none'), 'pass');
  });

  it('names the meta tag and the header in the evidence when both have a value', async () => {
    const home = `<html lang="en"><head><title>S</title><meta name="robots" content="index, follow">
      </head><body><main><h1>S</h1><p>${'Copy. '.repeat(40)}</p></main></body></html>`;
    const report = await scanRoutes(
      'https://r.example',
      {
        '/': {
          headers: { 'content-type': 'text/html', 'x-robots-tag': 'noindex' },
          chunks: [home],
        },
      },
      { uaProbes: false },
    );
    const check = report.checks.find((entry) => entry.id === 'meta-robots-indexable');
    assert.deepEqual(
      [check?.status, check?.evidence],
      [
        'fail',
        'https://r.example has a noindex directive (meta robots "index, follow"; X-Robots-Tag "noindex")',
      ],
    );
  });
});
