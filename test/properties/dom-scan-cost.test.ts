/**
 * How the cost of the DOM scan grows with the page, for the page shapes that
 * made it grow faster than the page.
 *
 * Each case scans one page and a page that is `GROWTH` times smaller, and
 * compares the two costs. A linear scan then costs `GROWTH` times more and a
 * quadratic scan costs `GROWTH` squared times more, on every machine. No case
 * asserts a duration.
 *
 * The pages hold no links and no buttons. For those, jsdom 25 reads the
 * computed style and the labels of the page for each name, and that cost is
 * outside the rules.
 */

import { JSDOM } from 'jsdom';
import { describe, it } from 'vitest';

import { scanDom } from '../../src/index.js';
import { assertLinearCost } from '../support/cost.js';

function pageWith(body: string): Document {
  return new JSDOM(`<!doctype html><html lang="en"><body>${body}</body></html>`).window.document;
}

/** One level of bare nesting for each four elements below it. */
const ELEMENTS_PER_LEVEL = 4;

interface Shape {
  readonly what: string;
  /** How many times the large page repeats its unit. */
  readonly size: number;
  readonly body: (size: number) => string;
}

/** A new walk of the ancestors, the siblings or the form for each element makes each shape quadratic. */
const SHAPES: readonly Shape[] = [
  {
    what: 'a handler on each of 512 nested levels',
    size: 512,
    body: (size) => `${'<div onclick="x()"><span>t</span>'.repeat(size)}${'</div>'.repeat(size)}`,
  },
  {
    what: '2k groups of elements below a prefix a quarter as deep',
    size: 2_048,
    body: (size) => {
      const depth = size / ELEMENTS_PER_LEVEL;
      const groups = '<p><span>text</span></p><div onclick="x()">Open</div>'.repeat(size);
      return `${'<div>'.repeat(depth)}${groups}${'</div>'.repeat(depth)}`;
    },
  },
  {
    what: '4k identity fields in one form',
    size: 4_000,
    body: (size) => `<form>${'<input name="email" placeholder="Email">'.repeat(size)}</form>`,
  },
];

describe('property: the cost of scanDom() grows with the page, not faster', () => {
  for (const { what, size, body } of SHAPES) {
    it(what, async () => {
      await assertLinearCost(
        what,
        size,
        (count) => pageWith(body(count)),
        (page) => scanDom(page),
      );
    });
  }
});
