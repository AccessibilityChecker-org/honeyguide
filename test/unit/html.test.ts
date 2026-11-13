/**
 * The document model over parse5.
 *
 * Every case here is one that a regular-expression extraction, or the
 * hand-written tokenizer this replaced, got wrong. Real pages contain all of
 * them, which is the whole argument for a spec-complete parser.
 */

import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { describe, it } from 'vitest';

import { HtmlDocument, MAX_TREE_DEPTH, capNestingDepth } from '../../src/html/document.js';

/** The depth of the deepest element, where `<html>` is at depth 1. */
function deepest(doc: HtmlDocument): number {
  let depth = 0;
  for (const element of doc.allElements()) {
    let own = 0;
    for (let node = element; node.parent !== null; node = node.parent) own += 1;
    depth = Math.max(depth, own);
  }
  return depth;
}

/** A short, printable label for an input in an assertion message. */
function preview(input: string): string {
  return JSON.stringify(input.length > 24 ? `${input.slice(0, 24)}…` : input);
}

describe('parser: markup that breaks regular expressions', () => {
  it('does not end a tag at a > inside an attribute value', () => {
    const doc = HtmlDocument.parse('<a href="/x" title="a>b">Link text</a>');
    assert.equal(doc.links()[0]?.text, 'Link text');
    assert.equal(doc.first('a')?.attr('title'), 'a>b');
  });

  it('treats a bare < in prose as text, not a tag', () => {
    const doc = HtmlDocument.parse('<p>if a < b then c</p>');
    assert.equal(doc.text, 'if a < b then c');
    assert.equal(doc.elements('p').length, 1);
    assert.equal(doc.has('b'), false, '"< b" must not open an element');
  });

  it('does not read markup inside a script body', () => {
    const doc = HtmlDocument.parse('<script>var s = "</div><h1>fake</h1>";</script><h1>real</h1>');
    assert.deepEqual(
      doc.headings().map((heading) => heading.text),
      ['real'],
    );
  });

  it('does not end a script at a lookalike closing tag', () => {
    const doc = HtmlDocument.parse('<script>var a = "</scriptx>"; var b = 1;</script><p>after</p>');
    assert.equal(doc.text, 'after');
    assert.match(doc.first('script')?.rawContents ?? '', /var b = 1/);
  });

  it('closes unclosed p and li elements the way a browser would', () => {
    const doc = HtmlDocument.parse('<ul><li>One<li>Two</ul><p>Alpha<p>Beta');
    assert.equal(doc.elements('li').length, 2);
    assert.equal(doc.elements('li')[0]?.text, 'One');
    assert.equal(doc.elements('p').length, 2);
    assert.equal(doc.text, 'One Two Alpha Beta');
  });

  it('ignores a stray end tag', () => {
    const doc = HtmlDocument.parse('<div>text</span> more</div>');
    assert.equal(doc.text, 'text more');
  });

  it('reads unquoted attribute values', () => {
    const doc = HtmlDocument.parse('<img src=/a.png alt=Hello width=10>');
    const image = doc.first('img');
    assert.equal(image?.attr('src'), '/a.png');
    assert.equal(image?.attr('alt'), 'Hello');
  });

  it('reads valueless attributes', () => {
    const doc = HtmlDocument.parse('<input disabled required name="q">');
    assert.equal(doc.first('input')?.hasAttr('disabled'), true);
    assert.equal(doc.first('input')?.attr('disabled'), '');
  });

  it('does not see tags inside comments', () => {
    const doc = HtmlDocument.parse('<!-- <h1>not a heading</h1> --><h1>yes</h1>');
    assert.deepEqual(
      doc.headings().map((heading) => heading.text),
      ['yes'],
    );
  });

  it('survives an unterminated comment', () => {
    const doc = HtmlDocument.parse('<p>before</p><!-- never closed <h1>hidden</h1>');
    assert.equal(doc.headings().length, 0);
    assert.equal(doc.text, 'before');
  });

  it('keeps the first value when an attribute is duplicated', () => {
    const doc = HtmlDocument.parse('<a href="/first" href="/second">x</a>');
    assert.equal(doc.first('a')?.attr('href'), '/first');
  });

  it('is case-insensitive about tag and attribute names', () => {
    const doc = HtmlDocument.parse('<DIV CLASS="a"><IMG SRC="x.png" ALT="Cat"></DIV>');
    assert.equal(doc.first('img')?.attr('alt'), 'Cat');
    assert.equal(doc.elements('div').length, 1);
  });

  it('handles a self-closing tag', () => {
    const doc = HtmlDocument.parse('<br/><p>after</p>');
    assert.equal(doc.text, 'after');
  });

  it('survives hostile input through parsing AND every downstream read', () => {
    const hostile = [
      '<',
      '<<<<<<',
      '<div class="',
      '<a href=',
      '<!--',
      '<![CDATA[',
      '</',
      '<script>',
      '<a href="x" '.repeat(500),
      // `<p>` auto-closes, so repeating it makes a wide tree, not a deep one.
      // The genuinely deep case is below.
      '<p>'.repeat(5000),
      ' <div> </div>',
    ];
    for (const input of hostile) {
      const doc = HtmlDocument.parse(input);
      // Parsing returning is not the claim. Everything the checks actually call
      // has to survive too, which is where a recursive traversal would blow up.
      assert.doesNotThrow(() => doc.text, `.text threw on ${preview(input)}`);
      assert.doesNotThrow(() => doc.headings(), `.headings() threw on ${preview(input)}`);
      assert.doesNotThrow(() => doc.links(), `.links() threw on ${preview(input)}`);
      assert.doesNotThrow(() => [...doc.allElements()], `allElements threw on ${preview(input)}`);
    }
  });

  it('reads deeply nested markup without exhausting the stack', () => {
    // 10,000 levels of real nesting, about 110 KB: below every network limit
    // and fatal to any recursive walk.
    const depth = 10_000;
    const deep = `${'<div>'.repeat(depth)}x${'</div>'.repeat(depth)}`;
    const doc = HtmlDocument.parse(deep);

    // The text stays and the elements below the limit do not. `<html>` and
    // `<body>` take the first two levels.
    assert.equal(doc.text, 'x');
    assert.equal(doc.elements('div').length, MAX_TREE_DEPTH - 2);
  });

  it('keeps script contents verbatim, so JSON-LD stays parseable', () => {
    // Decoding entities inside a script rewrites its source: this JSON-LD
    // becomes `""hi""` and stops being JSON at all.
    const source = '{"@type":"Product","name":"&quot;hi&quot;"}';
    const doc = HtmlDocument.parse(`<script type="application/ld+json">${source}</script>`);

    assert.equal(doc.jsonLdBlocks()[0], source, 'script contents were altered');
    // Decoding would leave three consecutive quote marks, which is not JSON.
    assert.doesNotThrow(() => JSON.parse(doc.jsonLdBlocks()[0] ?? ''));
    // HTML does not resolve character references inside a script, so the value
    // is the literal text the author wrote.
    const parsed = JSON.parse(doc.jsonLdBlocks()[0] ?? '') as { name: string };
    assert.equal(parsed.name, '&quot;hi&quot;');
  });

  it('still decodes entities in ordinary text', () => {
    assert.equal(HtmlDocument.parse('<p>caf&eacute; &amp; bar</p>').text, 'café & bar');
  });

  it('accepts a non-string without throwing', () => {
    assert.equal(HtmlDocument.parse(undefined as unknown as string).text, '');
    assert.equal(HtmlDocument.parse(null as unknown as string).text, '');
  });
});

describe('document model: the queries the checks use', () => {
  const page = `<!doctype html>
    <html lang="en-GB">
    <head>
      <title>  Shop &amp; Save  </title>
      <meta name="description" content="Everything you need.">
      <meta property="og:image" content="/og.png">
      <link rel="canonical" href="https://example.com/">
      <script type="application/ld+json">{"@type":"Organization"}</script>
    </head>
    <body>
      <header><nav><a href="/a">Alpha</a></nav></header>
      <main><h1>Title</h1><h3>Skipped</h3>
        <img src="a.png" alt="A"><img src="b.png">
        <a href="/b">Click <em>here</em></a>
      </main>
      <footer>Footer</footer>
    </body></html>`;
  const doc = HtmlDocument.parse(page);

  it('reads the title with entities decoded and whitespace collapsed', () => {
    assert.equal(doc.title, 'Shop & Save');
  });

  it('reads html lang', () => {
    assert.equal(doc.lang, 'en-GB');
  });

  it('reads meta by name and by property', () => {
    assert.equal(doc.metaByName('description'), 'Everything you need.');
    assert.equal(doc.metaByProperty('og:image'), '/og.png');
    assert.equal(doc.metaByName('nonexistent'), undefined);
  });

  it('reads link rels', () => {
    assert.equal(doc.linkRels('canonical').length, 1);
  });

  it('returns headings in document order with their levels', () => {
    assert.deepEqual(doc.headings(), [
      { level: 1, text: 'Title' },
      { level: 3, text: 'Skipped' },
    ]);
  });

  it('flattens link text across nested elements', () => {
    const link = doc.links().find((candidate) => candidate.href === '/b');
    assert.equal(link?.text, 'Click here');
  });

  it('distinguishes images with and without alt', () => {
    const images = doc.elements('img');
    assert.equal(images.length, 2);
    assert.equal(images.filter((image) => image.hasAttr('alt')).length, 1);
  });

  it('finds landmark elements', () => {
    for (const tag of ['header', 'nav', 'main', 'footer']) {
      assert.equal(doc.has(tag), true, `${tag} not found`);
    }
  });

  it('extracts JSON-LD block bodies', () => {
    assert.deepEqual(doc.jsonLdBlocks(), ['{"@type":"Organization"}']);
  });

  it('excludes script, style and template text from the rendered text', () => {
    const noisy = HtmlDocument.parse(
      '<p>keep</p><script>drop()</script><style>.drop{}</style><template>drop</template>',
    );
    assert.equal(noisy.text, 'keep');
  });

  it('knows when an element sits inside a code sample', () => {
    const withSample = HtmlDocument.parse('<pre><code><form toolname="x"></form></code></pre>');
    const form = withSample.first('form');
    assert.equal(form?.isWithin(new Set(['pre', 'code'])), true);
    assert.equal(form?.isWithin(new Set(['table'])), false);
  });
});

describe("character references (parse5's full table)", () => {
  it('decodes the common named and numeric references', () => {
    assert.equal(
      HtmlDocument.parse('<p>a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39;</p>').text,
      'a & b <c> "d" \'e\'',
    );
    assert.equal(HtmlDocument.parse('<p>&#8212;&#x2014;</p>').text, '——');
    assert.equal(HtmlDocument.parse('<p>caf&eacute;</p>').text, 'café');
  });

  it('leaves an unknown reference alone rather than deleting it', () => {
    assert.equal(HtmlDocument.parse('<p>&zzznotreal;</p>').text, '&zzznotreal;');
    // `&not` is a legacy reference the standard resolves WITHOUT a semicolon,
    // so `&notarealentity;` really is `¬arealentity;` in a browser. The old
    // hand-written table did not know that, and asserted the opposite.
    assert.equal(HtmlDocument.parse('<p>&notarealentity;</p>').text, '¬arealentity;');
  });

  it('resolves numeric references the standard calls errors to U+FFFD', () => {
    // A NAMED reference that is not in the table may not be a reference at all,
    // so it stays verbatim. A NUMERIC one is unambiguously a reference, and the
    // standard says an out-of-range value, null, or a lone surrogate is
    // U+FFFD. Emitting the surrogate would put an unpaired code unit into
    // strings that are later serialised as JSON.
    assert.equal(HtmlDocument.parse('<p>&#999999999;</p>').text, '\uFFFD');
    assert.equal(HtmlDocument.parse('<p>&#0;</p>').text, '\uFFFD');
    assert.equal(HtmlDocument.parse('<p>&#xD800;</p>').text, '\uFFFD');
    assert.equal(HtmlDocument.parse('<p>&zzznotreal;</p>').text, '&zzznotreal;');
  });

  it('does not read entity names through the prototype chain', () => {
    // `&constructor;` became the source text of a built-in function, because
    // the old table was a plain object indexed without an own-property check.
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const text = HtmlDocument.parse(`<p>&${name};</p>`).text;
      assert.ok(!text.includes('function'), `&${name}; -> ${JSON.stringify(text)}`);
      assert.ok(!text.includes('[object'), `&${name}; -> ${JSON.stringify(text)}`);
    }
  });

  it('remaps the windows-1252 references legacy tools emitted', () => {
    // 0x80-0x9F are C1 controls and no author ever meant one. `&#147;` is a
    // left double quote in every real document; passing it through put an
    // invisible control character into titles and evidence strings.
    assert.equal(HtmlDocument.parse('<p>&#147;quoted&#148;</p>').text, '\u201cquoted\u201d');
    assert.equal(HtmlDocument.parse('<p>&#151;dash</p>').text, '\u2014dash');
    assert.equal(HtmlDocument.parse('<p>&#128;</p>').text, '€');
    // The correctly-spelled references for the same characters are untouched.
    assert.equal(HtmlDocument.parse('<p>&#8220;ok&#8221;</p>').text, '\u201cok\u201d');
  });

  it('treats named references as case-sensitive, because HTML does', () => {
    // `&Uuml;` is U+00DC and `&uuml;` is U+00FC. Case-folding the lookup
    // decoded German and French headings to the wrong case.
    assert.equal(HtmlDocument.parse('<p>&Uuml;ber uns</p>').text, 'Über uns');
    assert.equal(HtmlDocument.parse('<p>&Eacute;cole</p>').text, 'École');
    assert.equal(HtmlDocument.parse('<p>&Auml;pfel &auml;pfel</p>').text, 'Äpfel äpfel');
    // The all-caps ASCII aliases HTML really does define still decode.
    assert.equal(HtmlDocument.parse('<p>&AMP;&LT;&GT;&COPY;</p>').text, '&<>©');
    // A spelling HTML does not define is left alone rather than guessed at.
    assert.equal(HtmlDocument.parse('<p>&Amp;</p>').text, '&Amp;');
  });
});

describe('parser: raw-text end tags', () => {
  it('finds the end tag when a character above ASCII changes length in lower case', () => {
    // U+0130 (Turkish dotted capital I) lowercases to TWO code units, so an
    // index into a lowercased copy of the document no longer addresses the same
    // character in the original. Searching a lowered copy shifted every offset
    // after it by one: the JSON-LD block came back with a trailing `</`.
    const json = '{"@type":"Organization","name":"X"}';
    const doc = HtmlDocument.parse(
      `<html><head><title>İstanbul Otelleri</title>` +
        `<script type="application/ld+json">${json}</script></head>` +
        `<body><h1>İstanbul</h1></body></html>`,
    );

    assert.equal(doc.title, 'İstanbul Otelleri');
    assert.equal(doc.jsonLdBlocks()[0], json);
    assert.doesNotThrow(() => JSON.parse(doc.jsonLdBlocks()[0] ?? ''));
  });

  it('closes a raw-text element whatever case its end tag is written in', () => {
    const doc = HtmlDocument.parse('<SCRIPT>var a = 1;</ScRiPt><p>after</p>');
    assert.equal(doc.text, 'after');
    assert.match(doc.first('script')?.rawContents ?? '', /var a = 1/);
  });
});

describe('document model: text that renders for nobody', () => {
  it('excludes text behind the hidden attribute or an inline display:none', () => {
    // `server-rendered-content` is the heaviest check in the table and one
    // clause of the readable floor, and it counted this: an empty app shell
    // with a `<div hidden>` was reported as server-rendered and promoted to
    // `operable` over a note saying agents could use it today.
    const hidden = [
      '<div hidden>copy</div>',
      '<div hidden="">copy</div>',
      '<div style="display:none">copy</div>',
      '<div style="color:red; display: none;">copy</div>',
      '<div style="display:none!important">copy</div>',
      '<div style="visibility:hidden">copy</div>',
      '<div hidden><p>nested copy</p></div>',
    ];
    for (const markup of hidden) {
      assert.equal(HtmlDocument.parse(`<p>shown</p>${markup}`).text, 'shown', markup);
    }
  });

  it('does not treat a hidden <body> or <html> as hiding the page', () => {
    // `<body style="display:none">` is the anti-flicker pattern a site's own
    // JavaScript removes on load. Treating it as hidden zeroed the whole
    // page's text and read a server-rendered page as blank -- and
    // `visibleTextLength`, which clones <body> and queries inside the clone,
    // can never match its own root, so the two disagreed about one page.
    const page = (root: string): string =>
      `<!doctype html><html${root === 'html' ? ' style="display:none"' : ''}>` +
      `<head><title>T</title></head><body${root === 'body' ? ' hidden' : ''}>` +
      `<p>Hello world here</p></body></html>`;

    for (const root of ['none', 'body', 'html']) {
      assert.equal(HtmlDocument.parse(page(root)).text, 'Hello world here', root);
    }
  });

  it('does not count the title as page copy', () => {
    // A client-rendered shell was reported as having "4 chars of visible
    // text"; the four characters were its <title>. `document.title` reads the
    // element directly, so it still sees it.
    const doc = HtmlDocument.parse(
      '<!doctype html><html><head><title>Shop</title></head><body><div id="root"></div></body></html>',
    );
    assert.equal(doc.text, '');
    assert.equal(doc.title, 'Shop');
  });

  it('costs no more for a long style attribute than a short one', () => {
    // The hidden test was re-run once per child and once per text run, so the
    // inline-style regex turned `.text` into children x style length.
    const children = '<span>x</span>'.repeat(20_000);
    const page = `<div style="${';'.repeat(100_000)}">${children}</div>`;
    const started = Date.now();
    const text = HtmlDocument.parse(page).text;
    const elapsed = Date.now() - started;

    assert.equal(text.split(' ').length, 20_000);
    assert.ok(elapsed < 1_500, `a 254 KB page with a 100 KB style attribute took ${elapsed}ms`);
  });

  it('keeps text whose inline style does not hide it', () => {
    const shown = [
      '<div style="display:block">copy</div>',
      '<div style="display:inline-block">copy</div>',
      '<div style="visibility:visible">copy</div>',
      // `aria-hidden` hides from assistive technology; the text still renders.
      '<div aria-hidden="true">copy</div>',
    ];
    for (const markup of shown) {
      assert.match(HtmlDocument.parse(markup).text, /copy/, markup);
    }
  });
});

describe('parser: CDATA', () => {
  it('does not let an unterminated CDATA swallow the document', () => {
    // `<![CDATA[` was consumed to `]]>` or, failing that, to end of input. In
    // HTML content a browser treats it as a bogus comment ending at the first
    // `>`, so a page it renders in full stopped at the CDATA open for us.
    const doc = HtmlDocument.parse(
      '<!doctype html><html lang="en"><head><title>T</title></head><body><main>' +
        '<h1>Real heading</h1><![CDATA[ oops ' +
        '<p>Everything after this must still be visible.</p></main></body></html>',
    );
    assert.deepEqual(
      doc.headings().map((heading) => heading.text),
      ['Real heading'],
    );
    assert.match(doc.text, /Everything after this must still be visible/);
  });

  it('treats CDATA in HTML content as a bogus comment, as a browser does', () => {
    // Outside foreign content `<![CDATA[` is a bogus comment that ends at the
    // FIRST `>`. Whatever follows is markup again -- including, for a section
    // that carries a tag, the tag's own contents and the stray `]]>`. That is
    // what a browser renders, and the old parser's "consume to ]]>" was not.
    const doc = HtmlDocument.parse('<p>before</p><![CDATA[ <h1>not a heading</h1> ]]><p>after</p>');
    assert.equal(doc.headings().length, 0);
    assert.equal(doc.text, 'before not a heading ]]> after');
    assert.equal(
      HtmlDocument.parse('<p>before</p><![CDATA[ x ]]><p>after</p>').text,
      'before after',
    );
  });
});

describe('parser: cost', () => {
  it('parses a document full of raw-text elements in linear time', () => {
    // Lowercasing the whole document once per <script> made this quadratic:
    // 2 MiB of script tags took 20 seconds, blocking the event loop so that no
    // deadline or abort signal could fire.
    const scripts = '<script></script>'.repeat(120_000);
    const started = Date.now();
    const doc = HtmlDocument.parse(`<p>hello</p>${scripts}`);
    const elapsed = Date.now() - started;

    assert.equal(doc.text, 'hello');
    assert.ok(elapsed < 4_000, `parsing 2 MiB of script tags took ${elapsed}ms`);
  });
});

describe('depth guard', () => {
  it('does not change markup that a browser keeps', () => {
    // Unclosed paragraphs, list items, anchors and table rows are siblings
    // after the parser closes them; void elements and script text add no depth.
    const flat =
      `<ul>${'<li><a href="/x">x'.repeat(2_000)}</ul>` +
      '<p>t'.repeat(2_000) +
      '<br>'.repeat(2_000) +
      `<script>${'<div>'.repeat(3_000)}</script>`;
    assert.equal(capNestingDepth(flat), flat);
  });

  it('keeps every row of a long table that has no end tags', () => {
    // A guard that counted tags did not know that `<tr>` closes the open row.
    // It counted about 500 open elements and cut the cells of the later rows.
    const table = `<table>${'<tr><td>cell'.repeat(2_000)}</table>`;
    const doc = HtmlDocument.parse(table);

    assert.equal(doc.elements('tr').length, 2_000);
    assert.equal(doc.elements('td').length, 2_000);
    assert.equal(capNestingDepth(table), table);
  });

  // Each form hides an end tag from an HTML parser, so the elements nest. A
  // guard that matched tags in the source counted each end tag as real.
  const HIDDEN_END_TAGS: readonly { readonly what: string; readonly unit: string }[] = [
    { what: 'a comment', unit: '<div><!-- </div> -->' },
    { what: 'a CDATA section', unit: '<div><![CDATA[</div>]]>' },
    { what: 'a `<?` body', unit: '<div><?</div>?>' },
    { what: 'an attribute value', unit: '<div title="></div>">' },
  ];
  for (const { what, unit } of HIDDEN_END_TAGS) {
    it(`limits the depth when ${what} hides each end tag`, () => {
      const doc = HtmlDocument.parse(`${unit.repeat(3_000)}x`);

      assert.equal(deepest(doc), MAX_TREE_DEPTH);
      assert.equal(doc.text.at(-1), 'x');
    });
  }

  const DEEP_SHAPES: readonly { readonly what: string; readonly html: string }[] = [
    { what: 'inline elements', html: `${'<span>'.repeat(3_000)}x` },
    { what: 'formatting elements', html: `${'<b>'.repeat(3_000)}x` },
    { what: 'tables', html: `${'<table><tr><td>'.repeat(3_000)}x` },
    { what: 'lists', html: `${'<ul><li>'.repeat(3_000)}x` },
    { what: 'SVG groups', html: `<svg>${'<g>'.repeat(3_000)}x` },
    // `<title>` holds text in HTML and elements in SVG.
    { what: 'an SVG title', html: `<svg><title>${'<g>'.repeat(3_000)}x` },
  ];
  for (const { what, html } of DEEP_SHAPES) {
    it(`limits the depth of nested ${what}`, () => {
      const doc = HtmlDocument.parse(html);

      assert.equal(deepest(doc), MAX_TREE_DEPTH);
      assert.equal(deepest(HtmlDocument.parse(capNestingDepth(html))), MAX_TREE_DEPTH);
    });
  }

  it('takes a lower limit for a reader that needs one', () => {
    const capped = capNestingDepth('<p>a<b>b<i>c</i></b></p>', 3);

    assert.equal(capped, '<html><head></head><body><p>abc</p></body></html>');
  });

  it('does not change markup that reaches the limit and stops there', () => {
    const atLimit = '<p>a<b>b</b><i></i></p>';

    assert.equal(capNestingDepth(atLimit, 4), atLimit);
  });

  it('keeps the text of the removed elements, in document order', () => {
    const lead = '<div>'.repeat(MAX_TREE_DEPTH - 3);
    const html = `<body>${lead}<section>a<p>b<a href="/deep">c<em>d</em>e</a>f</p>g</section><h2>after</h2>`;

    for (const source of [html, capNestingDepth(html)]) {
      const doc = HtmlDocument.parse(source);
      assert.deepEqual(doc.first('section')?.children, []);
      assert.equal(doc.text, 'abcdefg after');
      assert.deepEqual(doc.headings(), [{ level: 2, text: 'after' }]);
    }
  });

  it('reads a removed element that has many children', () => {
    const lead = '<div>'.repeat(MAX_TREE_DEPTH);
    const doc = HtmlDocument.parse(`${lead}${'<i>x</i>'.repeat(300_000)}`);

    assert.equal(doc.has('i'), false);
    assert.equal(doc.text.length, 300_000);
  });

  it('removes the text that is never page copy with its element', () => {
    const lead = '<div>'.repeat(MAX_TREE_DEPTH);
    const html = `${lead}<p>copy<script>code()</script><style>p{}</style><template>inert</template>`;

    for (const source of [html, capNestingDepth(html)]) {
      assert.equal(HtmlDocument.parse(source).text, 'copy');
    }
  });

  it('does not let the text of a removed element become markup', () => {
    // parse5 writes the text of `<xmp>` as it is, so it must not write this
    // text as the text of `<xmp>` after the element is gone.
    const lead = '<div>'.repeat(MAX_TREE_DEPTH);
    const capped = capNestingDepth(`${lead}<xmp>${'<i>'.repeat(50)}</xmp>`);
    const doc = HtmlDocument.parse(capped);

    assert.equal(doc.has('i'), false);
    assert.equal(doc.text, '<i>'.repeat(50));
  });

  it('limits the depth inside a template', () => {
    const capped = capNestingDepth(`<template>${'<div>'.repeat(3_000)}x</template>`);
    const template = new JSDOM(capped).window.document.querySelector('template');

    // `<html>`, `<head>` and `<template>` take the first three levels.
    assert.equal(template?.content.querySelectorAll('div').length, MAX_TREE_DEPTH - 3);
    assert.equal(template?.content.textContent, 'x');
  });

  it('returns markup that jsdom also builds within the limit', () => {
    for (const { unit } of HIDDEN_END_TAGS) {
      const capped = capNestingDepth(`<!doctype html><title>t</title>${unit.repeat(3_000)}x`);
      const { document } = new JSDOM(capped).window;

      // `<html>` and `<body>` take the first two levels.
      assert.equal(document.querySelectorAll('div').length, MAX_TREE_DEPTH - 2);
      assert.equal(document.body.textContent?.at(-1), 'x');
      assert.equal(document.title, 't');
      assert.equal(document.compatMode, 'CSS1Compat');
    }
  });

  it('keeps parsing linear in depth', () => {
    const started = Date.now();
    HtmlDocument.parse(`${'<div>'.repeat(100_000)}x`);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_000, `100k nested divs took ${elapsed}ms`);
  });
});

describe('document model: what a non-scripting agent sees', () => {
  it('reads links inside <noscript> and not inside <template>', () => {
    const doc = HtmlDocument.parse(
      '<body><noscript><a href="/n">no-js</a></noscript><template><a href="/t">tpl</a></template><a href="/real">r</a></body>',
    );
    assert.deepEqual(
      doc.links().map((link) => link.href),
      ['/n', '/real'],
    );
  });

  it('does not take an SVG icon title as the document title', () => {
    const doc = HtmlDocument.parse('<body><svg><title>Search icon</title></svg><p>x</p></body>');
    assert.equal(doc.title, undefined);
    assert.equal(
      HtmlDocument.parse(
        '<head><title>Real</title></head><body><svg><title>icon</title></svg></body>',
      ).title,
      'Real',
    );
  });

  it("measures mainText as the page's own copy", () => {
    const nav = `<nav>${'<a href="/c">Category</a>'.repeat(40)}</nav>`;
    const wrapped = HtmlDocument.parse(
      `<body><div class="wrapper"><header>${nav}</header><div><p>Own copy here.</p></div><footer>${nav}</footer></div></body>`,
    );
    assert.equal(wrapped.mainText, 'Own copy here.');
    // Script, style, hidden and template text is not copy, at any level.
    const shell = HtmlDocument.parse(
      '<body><script>var s=1;</script><style>.a{}</style><div hidden>h</div><template>t</template>Lead. <div>Inner.</div></body>',
    );
    assert.equal(shell.mainText, 'Lead. Inner.');
    assert.equal(HtmlDocument.parse('<body><main>M</main><nav>N</nav></body>').mainText, 'M');
  });
});
