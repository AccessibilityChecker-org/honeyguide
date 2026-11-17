/**
 * The cost of a hostile external style sheet in `honeyguide --dom`.
 *
 * jsdom parses the sheet and resolves the cascade in synchronous code, so the
 * scan deadline cannot stop it. Each shape here is a sheet that a page can
 * name. The test loads it at two sizes and compares the two costs with each
 * other: a cost that grows in proportion to the size passes, a quadratic cost
 * fails. No limit is a number of milliseconds, so a slow machine changes both
 * sides of the comparison.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { assertLinearCost } from '../support/cost.js';
import { css, loadPage } from '../support/style-sheets.js';

const SIZE = 100_000;

const HEAD = '<link rel="stylesheet" href="/hostile.css">';
const BODY =
  '<div class="c"><a class="k" href="/x">click here</a><span class="s" onclick="go()">Buy</span></div>'.repeat(
    300,
  );

/** Fetch the sheet, give it to jsdom, and scan the page. */
const loadSheet = async (sheet: string): Promise<void> => {
  const page = await loadPage(
    HEAD,
    { 'https://shop.example/hostile.css': css(sheet) },
    { body: BODY, maxTotalBytes: 2 ** 30 },
  );
  page.doc.defaultView?.close();
  assert.deepEqual([page.read, page.unread], [1, 0], 'jsdom got the sheet');
};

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
      await assertLinearCost(what, SIZE, sheet, loadSheet);
    });
  }
});
