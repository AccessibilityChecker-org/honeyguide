/**
 * Rendered text, compared with a real browser parser.
 *
 * Malformed markup (`</>`, `<?xml …?>`, a cut tag) must not reach `document.text` as literal
 * source, because that text raises `server-rendered-content`, the heaviest check, and one clause of
 * the readable floor.
 *
 * jsdom uses the same parse5 as this module, so it is the reference for the text that the model
 * reads from the tree: hidden text, elements that do not render, and the joins of text runs. The
 * property: the text that an agent without rendering extracts is the text that a browser renders.
 */

import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { describe, it } from 'vitest';

import { HtmlDocument } from '../../src/html/document.js';

/**
 * Malformed constructs a real site produces, and the reason each is here.
 *
 * Every one of these is either something a CMS or template emits, or something
 * the scanner's own byte cap creates by cutting a body mid-construct.
 */
const MALFORMED: readonly { readonly what: string; readonly html: string }[] = [
  { what: 'nameless end tag', html: '<p>a</p><//><p>b</p>' },
  { what: 'empty end tag', html: '<p>a</p></><p>b</p>' },
  { what: 'end tag with only a space', html: '<p>a</p></ ><p>b</p>' },
  { what: 'xml prolog', html: '<?xml version="1.0" encoding="UTF-8"?><p>Real copy</p>' },
  { what: 'php left unexecuted', html: '<p>Welcome <?php echo footer(); ?> Bye</p>' },
  { what: 'processing instruction mid-prose', html: '<p>a<?foo bar?>b</p>' },
  { what: 'truncated inside a quoted attribute', html: '<p>Hello</p><a href="/x' },
  { what: 'truncated inside an attribute name', html: '<p>Hello</p><div class' },
  { what: 'truncated after an equals', html: '<p>Hello</p><a href=' },
  { what: 'truncated inside a tag name', html: '<p>Hello</p><sect' },
  { what: 'bare < in prose', html: '<p>if a < b then c</p>' },
  { what: 'bare < before a letter', html: '<p>a <b then c</p>' },
  { what: 'unclosed anchors', html: '<a href="/1">One<a href="/2">Two<a href="/3">Three' },
  { what: 'unclosed headings', html: '<h1>One<h1>Two<h1>Three' },
  { what: 'unclosed list items', html: '<ul><li>One<li>Two<li>Three</ul>' },
  { what: 'unclosed paragraphs', html: '<p>One<p>Two<p>Three' },
  { what: 'stray end tag', html: '<div>text</span> more</div>' },
  { what: 'unterminated comment', html: '<p>before</p><!-- never closed <p>hidden</p>' },
  { what: 'comment containing markup', html: '<!-- <h1>not a heading</h1> --><h1>yes</h1>' },
  {
    what: 'script containing markup',
    html: '<script>var s = "</div><h1>x</h1>";</script><p>after</p>',
  },
  { what: 'style containing braces', html: '<style>.a{content:"<p>"}</style><p>after</p>' },
  { what: 'self-closing div', html: '<div/><p>after</p>' },
  { what: 'duplicate attribute', html: '<a href="/first" href="/second">x</a>' },
  { what: 'unquoted attribute values', html: '<img src=/a.png alt=Hello width=10><p>after</p>' },
  { what: 'valueless attributes', html: '<input disabled required name="q"><p>after</p>' },
  { what: 'attribute value containing >', html: '<a href="/x" title="a>b">Link</a>' },
  { what: 'uppercase tags', html: '<DIV><P>Copy</P></DIV>' },
  { what: 'mixed-case end tag', html: '<script>var a=1;</ScRiPt><p>after</p>' },
  { what: 'end tag with a slash', html: '<script>var a=1;</script/><p>after</p>' },
  { what: 'nested identical inline tags', html: '<b>a<b>b<b>c</b></b></b>' },
  { what: 'table without tbody', html: '<table><tr><td>cell</td></tr></table>' },
  { what: 'doctype with extra spacing', html: '<!doctype  html><p>Copy</p>' },
  { what: 'bogus doctype', html: '<!nonsense><p>Copy</p>' },
];

/** Whitespace-insensitive, for the run-joining difference described above. */
function squashed(text: string): string {
  return text.replace(/\s+/g, '');
}

/**
 * The rendered text of the browser, on the same terms. `body.textContent` includes the source of
 * `<script>` and `<style>`, which `HtmlDocument.text` excludes. The reference excludes it too, or
 * the test measures the difference between two definitions.
 */
function browserText(dom: JSDOM): string {
  const clone = dom.window.document.body.cloneNode(true) as Element;
  for (const stripped of clone.querySelectorAll('script, style, noscript, template, title')) {
    stripped.remove();
  }
  return clone.textContent ?? '';
}

describe('property: rendered text matches a browser parser on malformed markup', () => {
  for (const { what, html } of MALFORMED) {
    it(what, () => {
      const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
      try {
        const browser = browserText(dom);
        const ours = HtmlDocument.parse(html).text;

        assert.equal(
          squashed(ours),
          squashed(browser),
          `rendered text differs from the browser\n  ours:    ${JSON.stringify(ours)}\n  browser: ${JSON.stringify(browser)}`,
        );
        // Source markup reaches the text only where the browser renders it too
        // (HTML-content CDATA does render its `]]>`).
        assert.equal(
          /[<>]/.test(ours),
          /[<>]/.test(browser),
          `angle brackets: ${JSON.stringify(ours)}`,
        );
      } finally {
        dom.window.close();
      }
    });
  }

  it('matches the browser on the two constructs the old parser diverged on', () => {
    // parse5 reads HTML-content CDATA and runs the adoption agency algorithm, so the model must
    // agree with the browser on both.
    for (const html of [
      '<p>a</p><![CDATA[ <b>x</b> ]]><p>b</p>',
      '<ul><li><div><a href="/a">A</div><li>B</ul>',
    ]) {
      const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
      try {
        const doc = HtmlDocument.parse(html);
        assert.equal(squashed(doc.text), squashed(browserText(dom)), html);
        assert.deepEqual(
          doc.links().map((link) => squashed(link.text)),
          [...dom.window.document.querySelectorAll('a')].map((anchor) =>
            squashed(anchor.textContent ?? ''),
          ),
          html,
        );
      } finally {
        dom.window.close();
      }
    }
  });

  it('agrees with the browser about how many links and headings there are', () => {
    // An unclosed `<a>` must not nest: each anchor would have the rest of the page as its link
    // text, and `link-text-quality` compares that text exactly.
    const cases = [
      '<a href="/1">One<a href="/2">Two<a href="/3">Three',
      '<h1>One<h2>Two<h1>Three',
      '<ul><li><a href="/a">A<li><a href="/b">B</ul>',
    ];

    for (const html of cases) {
      const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
      try {
        const doc = HtmlDocument.parse(html);
        const browserLinks = [...dom.window.document.querySelectorAll('a')].map((anchor) =>
          squashed(anchor.textContent ?? ''),
        );
        assert.deepEqual(
          doc.links().map((link) => squashed(link.text)),
          browserLinks,
          `link text differs for ${JSON.stringify(html)}`,
        );
        assert.equal(
          doc.headings().length,
          dom.window.document.querySelectorAll('h1,h2,h3,h4,h5,h6').length,
          `heading count differs for ${JSON.stringify(html)}`,
        );
      } finally {
        dom.window.close();
      }
    }
  });

  it('does not let an implicitly-closed element nest', () => {
    // Depth causes the cost: `links()` reads `element.text` for each anchor, and each enclosing
    // anchor walks the full tail again.
    for (const tag of ['a', 'p', 'li', 'h1', 'h2']) {
      const open = tag === 'li' ? '<ul>' : '';
      const html = `${open}${`<${tag}>x`.repeat(500)}`;
      const doc = HtmlDocument.parse(html);

      let deepest = 0;
      for (const element of doc.allElements()) {
        let depth = 0;
        let ancestor = element.parent;
        while (ancestor !== null) {
          depth += 1;
          ancestor = ancestor.parent;
        }
        deepest = Math.max(deepest, depth);
      }
      assert.ok(deepest < 10, `500 unclosed <${tag}> nested to depth ${deepest}`);
    }
  });
});
