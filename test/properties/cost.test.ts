/**
 * Linear cost on every synchronous hot path, over pathological shapes.
 *
 * Four separate quadratic paths shipped and were found one at a time, across
 * separate reviews: the tokenizer's raw-text scan, the engine's CSS-path
 * builder, a rule's per-node form walk, and the hidden-text test inside the
 * text walk. All four were on synchronous code, which is the part that matters:
 * `scan()` takes no deadline and no abort signal, and `HtmlDocument.parse` runs
 * inside a check where a blocked event loop means the scan deadline cannot fire.
 *
 * So this asserts the cost of the SHAPES rather than of the functions, and any
 * new quadratic on any of these paths fails here without anyone deciding to
 * look for it.
 */

import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { describe, it } from 'vitest';

import { HtmlDocument } from '../../src/html/document.js';
import { scan } from '../../src/index.js';
import { stripJsCommentsAndStrings } from '../../src/readiness/emerging.js';
import { assertCostOrder, assertLinearCost, JSDOM_SCAN_ORDER } from '../support/cost.js';

/**
 * Sizes are calibrated, not maximal.
 *
 * A test-runner timeout cannot interrupt synchronous work — which is precisely
 * what these bugs are — so the only way a regression fails FAST is for the
 * input to be small enough that even the quadratic version finishes. A
 * property test nobody waits for is a property test nobody runs.
 */

/** The inline style grows with the child count, so a cost per child times style length is quadratic. */
const STYLE_CHARS_PER_CHILD = 5;

const SCRIPT_BYTES = 600_000;

interface Shape {
  readonly what: string;
  /** How the cost may grow with `size`, when the shape has its own order. */
  readonly order?: number;
  /** The count in `what`: how many times the large input repeats its unit. */
  readonly size: number;
  readonly markup: (size: number) => string;
}

/** Page shapes an attacker or a careless CMS can produce, at realistic sizes. */
const PATHOLOGICAL_PAGES: readonly Shape[] = [
  {
    what: '50k raw-text elements (quadratic lowercasing)',
    size: 50_000,
    markup: (size) => `<p>hi</p>${'<script></script>'.repeat(size)}`,
  },
  {
    what: '16k children under one long inline style (hidden test per child)',
    size: 16_000,
    markup: (size) =>
      `<div style="${';'.repeat(size * STYLE_CHARS_PER_CHILD)}">${'<span>x</span>'.repeat(size)}</div>`,
  },
  {
    what: '10k levels of real nesting',
    size: 10_000,
    markup: (size) => `${'<div>'.repeat(size)}x`,
  },
  // parse5's in-body stack walk is quadratic in depth without the guard.
  {
    what: '100k levels of nesting (0.5 MiB), the parse5 depth shape',
    size: 100_000,
    markup: (size) => `${'<div>'.repeat(size)}x`,
  },
  {
    what: '40k attributes on one tag',
    size: 40_000,
    markup: (size) => `<div ${'data-x="1" '.repeat(size)}>text</div>`,
  },
  {
    what: '200k character references',
    size: 200_000,
    markup: (size) => `<p>${'&amp;'.repeat(size)}</p>`,
  },
  { what: '400k bare angle brackets', size: 400_000, markup: (size) => '<'.repeat(size) },
  {
    what: '60k unterminated CDATA opens',
    size: 60_000,
    markup: (size) => `${'<![CDATA['.repeat(size)}x`,
  },
  {
    what: '20k JSON-LD blocks',
    size: 20_000,
    markup: (size) => '<script type="application/ld+json">{}</script>'.repeat(size),
  },
  { what: '100k comment opens', size: 100_000, markup: (size) => `${'<!--'.repeat(size)}x` },
  { what: '50k unclosed paragraphs', size: 50_000, markup: (size) => '<p>text'.repeat(size) },
];

describe('property: the HTML parser stays cheap on hostile markup', () => {
  for (const { what, size, markup } of PATHOLOGICAL_PAGES) {
    it(what, async () => {
      // `parse` is eager — it tokenizes and builds the tree — so it has to be
      // INSIDE the measurement. Calling it outside meant the first case here,
      // named for the historical tokenizer quadratic, could not fail.
      await assertLinearCost(what, size, markup, (html) => {
        const doc = HtmlDocument.parse(html);
        const read = [
          doc.text.length,
          doc.headings().length,
          doc.links().length,
          doc.jsonLdBlocks().length,
          [...doc.allElements()].length,
        ];
        assert.equal(read.length, 5);
      });
    });
  }
});

/** DOM shapes that made `scan()` super-linear, each at a size a real page reaches. */
const PATHOLOGICAL_DOMS: readonly Shape[] = [
  {
    what: '700 sibling links (CSS-path nth-of-type)',
    size: 700,
    markup: (size) => `<div>${'<a href="/x">click here</a>'.repeat(size)}</div>`,
  },
  {
    what: '600 labelled identity fields in one form',
    size: 600,
    markup: (size) =>
      `<form>${Array.from(
        { length: size },
        (_unused, index) =>
          `<label for="f${index}">Email ${index}</label><input id="f${index}" name="email${index}">`,
      ).join('')}</form>`,
  },
  {
    what: '800 unlabelled fields in one form',
    size: 800,
    markup: (size) => `<form>${'<input name="email" placeholder="Email">'.repeat(size)}</form>`,
  },
  {
    what: '800 buttons with generic names',
    size: 800,
    markup: (size) => '<button>click here</button>'.repeat(size),
  },
  // `nonsemantic-control` reads the ancestors and the subtree of each node,
  // so its cost is quadratic in nesting depth. An HTML parser stops at 512
  // levels. A third factor of depth is the fault: a style read that goes up
  // through each ancestor, for each descendant, took three minutes.
  {
    what: '800 nested divs each with a click handler',
    order: 2,
    size: 800,
    markup: (size) => `${'<div onclick="x()">'.repeat(size)}text${'</div>'.repeat(size)}`,
  },
  {
    what: '1.5k images without alt',
    size: 1_500,
    markup: (size) => '<img src="a.png">'.repeat(size),
  },
];

describe('property: scan() stays cheap on hostile DOMs', () => {
  for (const { what, order = JSDOM_SCAN_ORDER, size, markup } of PATHOLOGICAL_DOMS) {
    it(what, async () => {
      const doms: JSDOM[] = [];
      const documentOfSize = (count: number): Document => {
        const dom = new JSDOM(
          `<!doctype html><html lang="en"><body>${markup(count)}</body></html>`,
        );
        doms.push(dom);
        return dom.window.document as unknown as Document;
      };
      try {
        await assertCostOrder({ order, what, size }, documentOfSize, (doc) => scan(doc));
      } finally {
        for (const dom of doms) dom.window.close();
      }
    });
  }
});

describe('property: the inline-script stripper stays linear', () => {
  const shapes: readonly { readonly what: string; readonly unit: string }[] = [
    {
      what: 'regex literals and divisions',
      unit: 'var a=b/c;var re=/[\'"]+/g;function f(x){return x/2}',
    },
    { what: 'string literals', unit: 'var s="text";var t=\'more\';' },
    { what: 'template literals', unit: 'var s=`a${b}c`;' },
    { what: 'line comments', unit: '// note\nvar a=1;\n' },
    { what: 'block comments', unit: '/* note */var a=1;' },
    { what: 'bare slashes', unit: 'a/b/c/d/e/' },
    { what: 'unterminated quotes', unit: 'var s="open\n' },
  ];

  for (const { what, unit } of shapes) {
    it(what, async () => {
      await assertLinearCost(
        what,
        Math.ceil(SCRIPT_BYTES / unit.length),
        (repeats) => unit.repeat(repeats),
        stripJsCommentsAndStrings,
      );
    });
  }
});
