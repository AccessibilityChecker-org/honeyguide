/**
 * Wall-clock ceilings on every synchronous hot path, over pathological shapes.
 *
 * Four separate quadratic paths shipped and were found one at a time, across
 * separate reviews: the tokenizer's raw-text scan, the engine's CSS-path
 * builder, a rule's per-node form walk, and the hidden-text test inside the
 * text walk. All four were on synchronous code, which is the part that matters:
 * `scanDom()` takes no deadline and no abort signal, and `HtmlDocument.parse` runs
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
import { scanDom } from '../../src/index.js';
import { stripJsCommentsAndStrings } from '../../src/readiness/emerging.js';

/**
 * Generous on purpose.
 *
 * Every historical failure was 2.5 to 40 SECONDS on inputs this size, and the
 * fixed versions are tens of milliseconds. A ceiling three orders of magnitude
 * above the target does not go flaky on a loaded machine, and still fails the
 * moment something goes quadratic again.
 */
const CEILING_MS = 2_500;

/**
 * Sizes are calibrated, not maximal.
 *
 * A test-runner timeout cannot interrupt synchronous work — which is precisely
 * what these bugs are — so the only way a regression fails FAST is for the
 * input to be small enough that even the quadratic version finishes. Each size
 * below was chosen so the fixed code takes tens of milliseconds and the
 * historical broken code takes five to fifteen seconds: far enough apart to
 * fail unambiguously, close enough that a red suite still returns promptly.
 * Reintroducing a bug with the sizes set to "obviously catastrophic" ran past
 * ten minutes on one case, and a property test nobody waits for is a property test nobody runs.
 */

function timed(what: string, work: () => void): void {
  const started = Date.now();
  work();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < CEILING_MS, `${what} took ${elapsed}ms (ceiling ${CEILING_MS}ms)`);
}

/** Page shapes an attacker or a careless CMS can produce, at realistic sizes. */
const PATHOLOGICAL_PAGES: readonly { readonly what: string; readonly html: string }[] = [
  {
    what: '50k raw-text elements (quadratic lowercasing)',
    html: `<p>hi</p>${'<script></script>'.repeat(50_000)}`,
  },
  {
    what: '16k children under one long inline style (hidden test per child)',
    html: `<div style="${';'.repeat(80_000)}">${'<span>x</span>'.repeat(16_000)}</div>`,
  },
  { what: '10k levels of real nesting', html: `${'<div>'.repeat(10_000)}x` },
  // parse5's in-body stack walk is quadratic in depth without the guard: this
  // size took 46 seconds uncapped and takes tens of milliseconds capped.
  {
    what: '100k levels of nesting (0.5 MiB), the parse5 depth shape',
    html: `${'<div>'.repeat(100_000)}x`,
  },
  { what: '40k attributes on one tag', html: `<div ${'data-x="1" '.repeat(40_000)}>text</div>` },
  { what: '200k character references', html: `<p>${'&amp;'.repeat(200_000)}</p>` },
  { what: '400k bare angle brackets', html: '<'.repeat(400_000) },
  { what: '60k unterminated CDATA opens', html: `${'<![CDATA['.repeat(60_000)}x` },
  {
    what: '20k JSON-LD blocks',
    html: '<script type="application/ld+json">{}</script>'.repeat(20_000),
  },
  { what: '100k comment opens', html: `${'<!--'.repeat(100_000)}x` },
  { what: '50k unclosed paragraphs', html: '<p>text'.repeat(50_000) },
];

describe('property: the HTML parser stays cheap on hostile markup', () => {
  for (const { what, html } of PATHOLOGICAL_PAGES) {
    it(what, () => {
      // `parse` is eager — it tokenizes and builds the tree — so it has to be
      // INSIDE the ceiling. Calling it outside meant the first case here,
      // named for the historical tokenizer quadratic, could not fail: 38ms
      // became 3,437ms and the property test stayed green.
      timed(what, () => {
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

/** DOM shapes that made `scanDom()` super-linear, each at a size a real page reaches. */
const PATHOLOGICAL_DOMS: readonly { readonly what: string; readonly body: string }[] = [
  {
    what: '700 sibling links (CSS-path nth-of-type)',
    body: `<div>${'<a href="/x">click here</a>'.repeat(700)}</div>`,
  },
  {
    what: '600 labelled identity fields in one form',
    body: `<form>${Array.from(
      { length: 600 },
      (_unused, index) =>
        `<label for="f${index}">Email ${index}</label><input id="f${index}" name="email${index}">`,
    ).join('')}</form>`,
  },
  {
    what: '800 unlabelled fields in one form',
    body: `<form>${'<input name="email" placeholder="Email">'.repeat(800)}</form>`,
  },
  {
    what: '800 buttons with generic names',
    body: '<button>click here</button>'.repeat(800),
  },
  {
    what: '800 nested divs each with a click handler',
    body: `${'<div onclick="x()">'.repeat(800)}text${'</div>'.repeat(800)}`,
  },
  {
    what: '1.5k images without alt',
    body: '<img src="a.png">'.repeat(1_500),
  },
];

describe('property: scanDom() stays cheap on hostile DOMs', () => {
  for (const { what, body } of PATHOLOGICAL_DOMS) {
    it(what, () => {
      const dom = new JSDOM(`<!doctype html><html lang="en"><body>${body}</body></html>`);
      try {
        const doc = dom.window.document as unknown as Document;
        timed(what, () => {
          scanDom(doc);
        });
      } finally {
        dom.window.close();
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
    it(what, () => {
      const source = unit.repeat(Math.ceil(600_000 / unit.length));
      timed(`${what} (${source.length} bytes)`, () => {
        stripJsCommentsAndStrings(source);
      });
    });
  }
});
