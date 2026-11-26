import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { scanRoutes } from '../../../../test/support/readiness.js';

describe('readiness: server-rendered content', () => {
  it('does not count hidden markup as server-rendered text', async () => {
    const copy = 'Real looking product copy that is present in the markup. '.repeat(13);
    const shell = (inner: string): string =>
      `<!doctype html><html lang="en"><head><title>Shop</title>
      <meta name="description" content="A shop."></head><body><div id="root">${inner}</div>
      <script src="/app.js"></script></body></html>`;

    const verdict = async (inner: string): Promise<string> => {
      const report = await scanRoutes('https://spa.example', {
        '/': { headers: { 'content-type': 'text/html' }, chunks: [shell(inner)] },
      });
      const check = report.checks.find((entry) => entry.id === 'server-rendered-content');
      return `${check?.status ?? 'missing'}/${report.tier}/${report.tierNote === undefined ? 'no-floor' : 'floor'}`;
    };

    const empty = await verdict('');
    assert.match(empty, /^fail/);
    assert.equal(await verdict(`<div hidden><h1>Shop</h1><p>${copy}</p></div>`), empty);
    assert.equal(
      await verdict(`<div style="display:none"><h1>Shop</h1><p>${copy}</p></div>`),
      empty,
    );

    // Genuinely visible copy still passes, and still earns the floor.
    const real = await verdict(`<h1>Shop</h1><p>${copy}</p>`);
    assert.match(real, /^pass\/operable\/floor$/);
  });
});
