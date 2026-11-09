/**
 * The DOM engine and the parse5 document tree must agree on what markup hides.
 *
 * The two engines once carried their own copies of this rule, and the copies
 * drifted: the DOM engine lost the `html` / `body` exemption. This test puts
 * each engine on the same pages and compares the answers.
 */

import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { describe, it } from 'vitest';

import { isHiddenFromAccessibility } from '../../src/dom-utils.js';
import { HtmlDocument } from '../../src/html/document.js';

const COPY = 'Copy for the reader';

const page = (htmlAttrs: string, bodyAttrs: string, pAttrs: string): string =>
  `<!doctype html><html${htmlAttrs}><head><title>T</title></head>` +
  `<body${bodyAttrs}><p id="copy"${pAttrs}>${COPY}</p></body></html>`;

const domEngineHides = (markup: string): boolean => {
  const dom = new JSDOM(markup);
  try {
    const copy = dom.window.document.getElementById('copy');
    assert.ok(copy !== null);
    return isHiddenFromAccessibility(copy as unknown as Element, new WeakMap());
  } finally {
    dom.window.close();
  }
};

const documentTreeHides = (markup: string): boolean =>
  !HtmlDocument.parse(markup).text.includes(COPY);

describe('markup hiding: the DOM engine and the document tree agree', () => {
  const cases: readonly { name: string; markup: string; hidden: boolean }[] = [
    { name: 'plain page', markup: page('', '', ''), hidden: false },
    { name: 'body display:none', markup: page('', ' style="display:none"', ''), hidden: false },
    { name: 'body hidden', markup: page('', ' hidden', ''), hidden: false },
    { name: 'html display:none', markup: page(' style="display:none"', '', ''), hidden: false },
    {
      name: 'html visibility:hidden',
      markup: page(' style="visibility:hidden"', '', ''),
      hidden: false,
    },
    { name: 'element display:none', markup: page('', '', ' style="display:none"'), hidden: true },
    {
      name: 'element visibility:hidden',
      markup: page('', '', ' style="visibility:hidden"'),
      hidden: true,
    },
    { name: 'element hidden', markup: page('', '', ' hidden'), hidden: true },
  ];

  for (const { name, markup, hidden } of cases) {
    it(`gives the same answer for ${name}`, () => {
      assert.equal(domEngineHides(markup), hidden, 'DOM engine');
      assert.equal(documentTreeHides(markup), hidden, 'document tree');
    });
  }
});
