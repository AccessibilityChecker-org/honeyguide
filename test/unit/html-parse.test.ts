/**
 * The tree that parse5 builds for markup that the HTML Standard repairs.
 *
 * The checks read links, headings and text from this tree. Each case holds
 * the tree that a browser builds, so a new parser version cannot change what
 * the checks read unseen.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { HtmlDocument } from '../../src/html/document.js';
import type { HtmlElement } from '../../src/html/document.js';

/** The element tree as one line: `body(p(b,i),table)`. */
function shape(element: HtmlElement | undefined): string {
  if (element === undefined) return '';
  if (element.children.length === 0) return element.tagName;
  return `${element.tagName}(${element.children.map(shape).join(',')})`;
}

const bodyShape = (html: string): string => shape(HtmlDocument.parse(html).first('body'));

const hrefs = (doc: HtmlDocument): (string | undefined)[] =>
  doc.elements('a').map((link) => link.attr('href'));

describe('malformed HTML', () => {
  it('splits a formatting element that ends out of order', () => {
    const doc = HtmlDocument.parse('<p><b><i>one</b>two</i>three</p>');
    assert.equal(shape(doc.first('body')), 'body(p(b(i),i))');
    assert.equal(doc.text, 'one two three');
  });

  it('ends an open link at the start of the next link', () => {
    const doc = HtmlDocument.parse('<a href=/x><div><a href=/y>in</a></div>after</a>');
    assert.equal(shape(doc.first('body')), 'body(a,div(a,a))');
    assert.deepEqual(hrefs(doc), ['/x', '/x', '/y']);
  });

  it('moves a link out of a table when the link is not in a cell', () => {
    const doc = HtmlDocument.parse(
      '<table><a href=/f>foster</a><tr><td><a href=/c>cell</a></td></tr></table>',
    );
    assert.equal(shape(doc.first('body')), 'body(a,table(tbody(tr(td(a)))))');
    assert.deepEqual(hrefs(doc), ['/f', '/c']);
  });

  it('closes each open element at the end of the input', () => {
    const doc = HtmlDocument.parse(
      '<html><head><title>T</title><body><div><p>one<p>two<h1>H<a href=/a>link',
    );
    assert.equal(doc.title, 'T');
    assert.equal(shape(doc.first('body')), 'body(div(p,p,h1(a)))');
    assert.equal(doc.headings()[0]?.text, 'H link');
  });

  it('drops a tag that the input ends in', () => {
    const doc = HtmlDocument.parse('<p>text<a href="/x');
    assert.equal(shape(doc.first('body')), 'body(p)');
    assert.equal(doc.text, 'text');
  });

  it('adds the new attributes of a second body tag to the first', () => {
    const doc = HtmlDocument.parse('<body class=a><p>x<body id=b class=c><p>y');
    assert.deepEqual(
      [...(doc.first('body')?.attributes ?? [])],
      [
        ['class', 'a'],
        ['id', 'b'],
      ],
    );
    assert.equal(doc.elements('body').length, 1);
  });

  it('reads attributes that have no white space between them', () => {
    const link = HtmlDocument.parse('<a href="/x"class="c"title=t>l</a>').first('a');
    assert.deepEqual(
      [...(link?.attributes ?? [])],
      [
        ['href', '/x'],
        ['class', 'c'],
        ['title', 't'],
      ],
    );
  });

  it('ignores a form inside a form', () => {
    const doc = HtmlDocument.parse(
      '<form action=/a><form action=/b><input name=q></form><input name=r></form>',
    );
    assert.equal(shape(doc.first('body')), 'body(form(input),input)');
    assert.equal(doc.first('form')?.attr('action'), '/a');
  });

  it('reads a title in the body as the title', () => {
    const doc = HtmlDocument.parse('<body><p>x<head><title>Late</title></head>');
    assert.equal(doc.title, 'Late');
  });
});

describe('input that parse5 7 read wrong', () => {
  it('reads two low surrogates in a row as text', () => {
    const doc = HtmlDocument.parse('<p>a\uDC00\uDC00b</p><a href="/\uDC00\uDC00">x</a>');
    assert.equal(doc.first('p')?.text, 'a\uDC00\uDC00b');
    assert.equal(doc.first('a')?.attr('href'), '/\uDC00\uDC00');
  });

  it('does not close an SVG element for an HTML form end tag', () => {
    const html = '<form><svg><rp></form><textarea><img src=/x alt=a></textarea></svg>';
    assert.equal(bodyShape(html), 'body(form(svg(rp(textarea))),img)');
  });
});

describe('a large page', () => {
  it('reads each row of a page of more than 2 MB', () => {
    const rows = 20_000;
    const row = (index: number): string =>
      `<tr><td><a href="/item/${index}">Item ${index}</a></td><td><svg><title>icon</title></svg>` +
      `<template><a href="/tpl">t</a></template></td><td>&euro; ${index}</td></tr>`;
    const html = `<title>Catalog</title><h1>Catalog</h1><table>${Array.from({ length: rows }, (_, index) => row(index)).join('')}</table><h2>End</h2>`;
    assert.ok(html.length > 2_000_000);

    const doc = HtmlDocument.parse(html);
    const links = doc.links();
    assert.equal(links.length, rows);
    assert.equal(links.at(-1)?.href, `/item/${rows - 1}`);
    assert.equal(links.at(-1)?.text, `Item ${rows - 1}`);
    assert.equal(doc.elements('tr').length, rows);
    assert.equal(doc.elements('td').length, rows * 3);
    assert.equal(doc.title, 'Catalog');
    assert.deepEqual(
      doc.headings().map((heading) => heading.text),
      ['Catalog', 'End'],
    );
    assert.ok(doc.text.endsWith(`Item ${rows - 1} € ${rows - 1} End`));
  });
});

describe('template', () => {
  it('keeps the contents of a nested template out of the tree', () => {
    const doc = HtmlDocument.parse(
      '<body><template><template><a href=/t>t</a></template><p>x</template><a href=/r>r</a>',
    );
    assert.equal(shape(doc.first('body')), 'body(template,a)');
    assert.deepEqual(hrefs(doc), ['/r']);
  });

  it('keeps the rest of the input in a template that has no end tag', () => {
    const doc = HtmlDocument.parse('<body><p>a<template><template><a href=/t>t</a><h1>x');
    assert.equal(shape(doc.first('body')), 'body(p(template))');
    assert.equal(doc.text, 'a');
    assert.equal(doc.headings().length, 0);
  });

  it('keeps table rows after a template in a table', () => {
    const doc = HtmlDocument.parse(
      '<table><template><tr><td><a href=/t>t</a></td></tr></template><tr><td>c</table>',
    );
    assert.equal(shape(doc.first('body')), 'body(table(template,tbody(tr(td))))');
    assert.equal(doc.text, 'c');
  });

  it('does not read a title or a meta element in a template', () => {
    const doc = HtmlDocument.parse(
      '<head><template><title>Tpl</title><meta name=description content=tpl></template><title>Real</title>',
    );
    assert.equal(doc.title, 'Real');
    assert.equal(doc.metaByName('description'), undefined);
  });

  it('does not read the links of a declarative shadow root', () => {
    const doc = HtmlDocument.parse(
      '<div><template shadowrootmode=open><a href=/s>s</a></template><a href=/l>l</a></div>',
    );
    assert.equal(doc.first('template')?.attr('shadowrootmode'), 'open');
    assert.deepEqual(hrefs(doc), ['/l']);
  });

  it('ignores a template end tag that has no start tag', () => {
    assert.equal(bodyShape('</template><p>a</template>b'), 'body(p)');
  });
});

describe('foreign content', () => {
  it('reads HTML in an SVG foreignObject', () => {
    const doc = HtmlDocument.parse(
      '<svg viewBox="0 0 1 1"><a xlink:href=/s><text>t</text></a><foreignObject><p>html<a href=/h>h</a></p></foreignObject></svg><h2>after</h2>',
    );
    assert.equal(shape(doc.first('body')), 'body(svg(a(text),foreignObject(p(a))),h2)');
    assert.equal(doc.first('svg')?.attr('viewBox'), '0 0 1 1');
    assert.equal(doc.first('a')?.attr('href'), '/s');
    assert.equal(doc.headings()[0]?.text, 'after');
  });

  it('gives an SVG element and attribute the case of the SVG specification', () => {
    const doc = HtmlDocument.parse('<svg VIEWBOX=1><foreignobject><p>x</foreignobject></svg>');
    assert.equal(shape(doc.first('svg')), 'svg(foreignObject(p))');
    assert.equal(doc.first('svg')?.attr('viewBox'), '1');
  });

  it('ends the SVG at an HTML start tag', () => {
    const doc = HtmlDocument.parse('<svg><g><p>out<circle></svg><h2>x</h2>');
    assert.equal(shape(doc.first('body')), 'body(svg(g),p(circle),h2)');
    assert.equal(doc.first('circle')?.parent?.tagName, 'p');
  });

  it('reads a CDATA section in SVG as text', () => {
    const doc = HtmlDocument.parse('<svg><![CDATA[<a href=/x>x</a>]]><a href=/y>y</a></svg>');
    assert.deepEqual(hrefs(doc), ['/y']);
    assert.equal(doc.text, '<a href=/x>x</a> y');
  });

  it('closes a self-closing SVG or MathML element', () => {
    assert.equal(
      bodyShape('<svg/><p>a<svg><g/><a href=/x/>t</svg><math/><p>b'),
      'body(svg,p(svg(g,a),math),p)',
    );
  });

  it('reads HTML in a MathML annotation-xml only for an HTML encoding', () => {
    const doc = HtmlDocument.parse(
      '<math><annotation-xml ENCODING="application/xhtml+xml"><div>d</div></annotation-xml><annotation-xml encoding=other><div>e</div></annotation-xml></math>',
    );
    assert.equal(shape(doc.first('body')), 'body(math(annotation-xml(div),annotation-xml),div)');
  });

  it('reads HTML in a MathML text element', () => {
    const doc = HtmlDocument.parse(
      '<math><mi>x</mi><mtext><b>b</b><a href=/m>m</a></mtext></math>',
    );
    assert.equal(shape(doc.first('math')), 'math(mi,mtext(b,a))');
    assert.deepEqual(hrefs(doc), ['/m']);
  });

  it('moves foreign content out of a table when it is not in a cell', () => {
    const doc = HtmlDocument.parse('<table><svg><a href=/s>s</a></svg><tr><td><math><mi>x</table>');
    assert.equal(shape(doc.first('body')), 'body(svg(a),table(tbody(tr(td(math(mi))))))');
  });

  it('does not read a select in SVG as an HTML select', () => {
    assert.equal(
      bodyShape('<svg><select><option>a</select></svg><p>x'),
      'body(svg(select(option)),p)',
    );
  });
});
