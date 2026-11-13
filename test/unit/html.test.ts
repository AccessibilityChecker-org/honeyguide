/**
 * The document model over parse5.
 *
 * Every case here is one that a regular-expression extraction, or the
 * hand-written tokenizer this replaced, got wrong. Real pages contain all of
 * them, which is the whole argument for a spec-complete parser.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { HtmlDocument, MAX_TREE_DEPTH, capNestingDepth } from '../../src/html/document.js';
import { assertLinearCost } from '../support/cost.js';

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

    // Nesting is capped where a browser caps it: the text survives, the
    // runaway tail of the subtree does not. Without the cap parse5's in-body
    // stack walk is quadratic in depth, and half a megabyte of nested divs
    // took 46 seconds with no deadline able to fire.
    assert.equal(doc.text, 'x');
    assert.equal(doc.elements('div').length, MAX_TREE_DEPTH);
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

  it('costs no more for a long style attribute than a short one', async () => {
    // The hidden test was re-run once per child and once per text run, so the
    // inline-style regex turned `.text` into children x style length.
    const page = (children: number): string =>
      `<div style="${';'.repeat(children * 5)}">${'<span>x</span>'.repeat(children)}</div>`;

    assert.equal(HtmlDocument.parse(page(20_000)).text.split(' ').length, 20_000);
    // The style grows with the child count, so that product is quadratic here.
    await assertLinearCost(
      'children under one long inline style',
      20_000,
      page,
      (html) => HtmlDocument.parse(html).text,
    );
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
  it('parses a document full of raw-text elements in linear time', async () => {
    // Lowercasing the whole document once per <script> made this quadratic:
    // 2 MiB of script tags took 20 seconds, blocking the event loop so that no
    // deadline or abort signal could fire.
    const page = (scripts: number): string => `<p>hello</p>${'<script></script>'.repeat(scripts)}`;

    assert.equal(HtmlDocument.parse(page(120_000)).text, 'hello');
    await assertLinearCost('script tags', 120_000, page, (html) => HtmlDocument.parse(html));
  });
});

describe('depth guard', () => {
  it('does not cut markup a browser keeps', () => {
    // Unclosed paragraphs, list items and anchors are SIBLINGS after implied
    // closing, not nesting; void elements and raw-text contents add no depth.
    const flat =
      `<ul>${'<li><a href="/x">x'.repeat(2_000)}</ul>` +
      '<p>t'.repeat(2_000) +
      '<br>'.repeat(2_000);
    assert.equal(capNestingDepth(flat), flat);
    const script = `<script>${'<div>'.repeat(3_000)}</script><p>after</p>`;
    assert.equal(capNestingDepth(script), script);
  });

  it('cuts only the tail of a runaway subtree', () => {
    const deep = `${'<div>'.repeat(MAX_TREE_DEPTH + 100)}x${'</div>'.repeat(MAX_TREE_DEPTH + 100)}<p>after</p>`;
    const capped = capNestingDepth(deep);
    const doc = HtmlDocument.parse(capped);
    assert.equal(doc.elements('div').length, MAX_TREE_DEPTH);
    assert.equal(doc.text, 'x after');
  });

  it('keeps parsing linear in depth', async () => {
    await assertLinearCost(
      'nested divs',
      100_000,
      (depth) => `${'<div>'.repeat(depth)}x`,
      (html) => HtmlDocument.parse(html),
    );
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
