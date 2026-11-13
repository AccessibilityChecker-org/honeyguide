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

import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { describe, it } from 'vitest';

import { scan } from '../../src/index.js';

/** The size ratio between the two pages of one comparison. */
const GROWTH = 32;

/** The limit is halfway between the expected order of growth and the next order. */
const HALF_AN_ORDER = 0.5;

/** The cheapest of this many runs counts, so one slow run cannot fail a case. */
const ATTEMPTS = 3;

const MICROSECONDS_PER_MS = 1_000;

/** CPU time of the process for `work`. Load on the machine does not change it much. */
function cpuMs(work: () => void): number {
  const before = process.cpuUsage();
  work();
  const used = process.cpuUsage(before);
  return (used.user + used.system) / MICROSECONDS_PER_MS;
}

/**
 * Assert that the cost of `read` grows no faster than `order` allows: 1 is
 * linear in the size of the input, 2 is quadratic.
 *
 * `inputOfSize` builds the input outside the measurement. The small input runs
 * `GROWTH` times in one measurement, so the clock reads a similar volume on
 * each side.
 */
function assertCostOrder<Input>(
  { order, what, size }: { readonly order: number; readonly what: string; readonly size: number },
  inputOfSize: (size: number) => Input,
  read: (input: Input) => unknown,
): void {
  const limit = GROWTH ** (order + HALF_AN_ORDER);
  const small = inputOfSize(size / GROWTH);
  const large = inputOfSize(size);
  let cheapestSmall = Infinity;
  let cheapestLarge = Infinity;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    cheapestLarge = Math.min(
      cheapestLarge,
      cpuMs(() => read(large)),
    );
    const batch = cpuMs(() => {
      for (let run = 0; run < GROWTH; run += 1) read(small);
    });
    cheapestSmall = Math.min(cheapestSmall, batch / GROWTH);
  }
  const ratio = cheapestLarge / cheapestSmall;
  assert.ok(
    ratio <= limit,
    `${what}: a page ${GROWTH} times larger cost ${ratio.toFixed(0)} times more ` +
      `(the limit is ${limit.toFixed(0)}; order ${order} gives ${GROWTH ** order} ` +
      `and order ${order + 1} gives ${GROWTH ** (order + 1)})`,
  );
}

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
    what: '8k sibling elements with a handler',
    size: 8_000,
    body: (size) => `<div>${'<span onclick="x()">t</span>'.repeat(size)}</div>`,
  },
  {
    what: '4k identity fields in one form',
    size: 4_000,
    body: (size) => `<form>${'<input name="email" placeholder="Email">'.repeat(size)}</form>`,
  },
];

describe('property: the cost of scan() grows with the page, not faster', () => {
  for (const { what, size, body } of SHAPES) {
    it(what, () => {
      assertCostOrder(
        { order: 1, what, size },
        (count) => pageWith(body(count)),
        (page) => scan(page),
      );
    });
  }
});
