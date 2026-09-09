/**
 * The HTML tokenizer and document model.
 *
 * Every case here is one the previous regular-expression extraction got wrong.
 * Real pages contain all of them, which is the whole argument for parsing.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { HtmlDocument } from '../../src/html/document.js';
import { decodeEntities, tokenize } from '../../src/html/tokenizer.js';

describe('tokenizer: markup that breaks regular expressions', () => {
  it('does not end a tag at a > inside an attribute value', () => {
    const doc = HtmlDocument.parse('<a href="/x" title="a>b">Link text</a>');
    assert.equal(doc.links()[0]?.text, 'Link text');
    assert.equal(doc.first('a')?.attr('title'), 'a>b');
  });

  it('treats a bare < in prose as text, not a tag', () => {
    const doc = HtmlDocument.parse('<p>if a < b then c</p>');
    assert.equal(doc.text, 'if a < b then c');
    assert.equal([...doc.allElements()].length, 1);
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

  it('never throws and always terminates on hostile input', () => {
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
      '<p>'.repeat(5000),
      ' <div> </div>',
    ];
    for (const input of hostile) {
      assert.doesNotThrow(
        () => HtmlDocument.parse(input),
        `threw on ${JSON.stringify(input.slice(0, 20))}`,
      );
      assert.doesNotThrow(() => tokenize(input));
    }
  });

  it('accepts a non-string without throwing', () => {
    assert.equal(HtmlDocument.parse(undefined as unknown as string).text, '');
    assert.deepEqual(tokenize(null as unknown as string), []);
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

describe('character references', () => {
  it('decodes the common named and numeric references', () => {
    assert.equal(
      decodeEntities('a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39;'),
      'a & b <c> "d" \'e\'',
    );
    assert.equal(decodeEntities('&#8212;&#x2014;'), '——');
    assert.equal(decodeEntities('caf&eacute;'), 'café');
  });

  it('leaves an unknown reference alone rather than deleting it', () => {
    assert.equal(decodeEntities('&notarealentity;'), '&notarealentity;');
  });

  it('leaves an out-of-range code point alone', () => {
    assert.equal(decodeEntities('&#999999999;'), '&#999999999;');
  });
});
