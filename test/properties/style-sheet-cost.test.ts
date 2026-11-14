/**
 * The cost of a hostile external style sheet in `honeyguide --dom`.
 *
 * jsdom parses the sheet and resolves the cascade in synchronous code, so the
 * scan deadline cannot stop it. Each shape here is a sheet that a page can
 * name. The test loads it at two sizes and compares the two durations with
 * each other: a cost that grows in proportion to the size passes, a quadratic
 * cost fails. No limit is a number of milliseconds, so a slow machine changes
 * both sides of the comparison.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { JSDOM } from 'jsdom';

import { loadStyleSheets, requestSheet } from '../../src/cli/style-sheets.js';
import { scanDom } from '../../src/index.js';
import { ScanBudget } from '../../src/net/budget.js';
import { HttpClient } from '../../src/net/http-client.js';
import { UrlPolicy } from '../../src/net/url-policy.js';
import { stubFetch, stubResolver } from '../support/net.js';

const SMALL = 25_000;
const LARGE = 4 * SMALL;

/**
 * Four times the input may cost four times the time. The factor 3 on top is
 * room for the garbage collector; a quadratic cost is 16 times and fails.
 */
const MAX_GROWTH = (LARGE / SMALL) * 3;

const RUNS = 3;

const PAGE = `<!doctype html><html lang="en"><head><link rel="stylesheet" href="/hostile.css"></head><body>${'<div class="c"><a class="k" href="/x">click here</a><span class="s" onclick="go()">Buy</span></div>'.repeat(300)}</body></html>`;

/** The shortest of a few runs: fetch the sheet, give it to jsdom, scan the page. */
async function cost(sheet: string): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < RUNS; run += 1) {
    const client = new HttpClient({
      fetchImpl: stubFetch(() => ({ headers: { 'content-type': 'text/css' }, chunks: [sheet] }))
        .fetch,
      policy: new UrlPolicy({ resolve: stubResolver({}) }),
      budget: new ScanBudget({ deadlineMs: 600_000, maxTotalBytes: 2 ** 30, maxRequests: 10 }),
      userAgent: 'honeyguide-test',
    });
    const dom = new JSDOM(PAGE, { url: 'https://shop.example/' });
    try {
      const doc = dom.window.document as unknown as Document;
      const started = performance.now();
      const load = await loadStyleSheets(doc, async (url, origins) =>
        requestSheet(client, url, origins),
      );
      scanDom(doc);
      best = Math.min(best, performance.now() - started);
      assert.deepEqual(load, { read: 1, unread: 0 }, 'jsdom got the sheet');
    } finally {
      dom.window.close();
    }
  }
  return best;
}

const SHAPES: readonly { readonly what: string; readonly sheet: (size: number) => string }[] = [
  {
    what: '100,000 rules',
    sheet: (size) =>
      Array.from({ length: size }, (_unused, index) => `.r${index}{display:none}`).join(''),
  },
  {
    what: '100,000 rules that hide other elements than the controls',
    sheet: (size) => '.c > i{display:none}'.repeat(size),
  },
  { what: '100,000 levels of nesting', sheet: (size) => `${'.c{'.repeat(size)}color:red` },
  {
    what: '100,000 levels of @media',
    sheet: (size) => `${'@media screen{'.repeat(size)}.k{color:red}`,
  },
  {
    what: 'one selector of 100,000 classes',
    sheet: (size) => `${'.k'.repeat(size)}{display:none}`,
  },
  {
    what: 'one selector of 100,000 descendant steps',
    sheet: (size) => `${'div '.repeat(size)}a{display:none}`,
  },
  {
    what: 'one selector list of 100,000 selectors',
    sheet: (size) =>
      `${Array.from({ length: size }, (_unused, index) => `.q${index}`).join(',')}{display:none}`,
  },
  {
    what: 'one rule of 100,000 declarations',
    sheet: (size) => `.k{${'color:red;'.repeat(size)}}`,
  },
  { what: '100,000 open blocks with no end', sheet: (size) => '.a{'.repeat(size) },
];

describe('property: a hostile style sheet costs in proportion to its size', () => {
  for (const { what, sheet } of SHAPES) {
    it(what, async () => {
      // A cost below that of a sheet with one rule is noise, not growth.
      const floor = await cost('.k{color:red}');
      const small = Math.max(await cost(sheet(SMALL)), floor);
      const large = await cost(sheet(LARGE));
      assert.ok(
        large <= small * MAX_GROWTH,
        `${what}: ${LARGE / SMALL} times the size cost ${(large / small).toFixed(1)} times the time`,
      );
    });
  }
});
