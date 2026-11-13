/**
 * The style sheet loader of `honeyguide --dom`: which sheets jsdom applies
 * after the load, and which sheets stay in the unread count.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { JSDOM } from 'jsdom';

import { countStyleSheets } from '../../src/cli/style-sheets.js';
import { HIDE_LINK, POINTER_CARD, css, loadPage } from '../support/style-sheets.js';

const link = (href: string, attributes = ''): string =>
  `<link rel="stylesheet" href="${href}" ${attributes}>`;

describe('style sheets: jsdom applies a sheet that the scan fetched', () => {
  it('reports the link and not the card when the page has no sheet', async () => {
    const page = await loadPage('', {});
    assert.deepEqual(
      [page.linkReported, page.cardReported, page.read, page.unread, page.requested.length],
      [true, false, 0, 0, 0],
    );
  });

  it('applies a sheet on the host of the page', async () => {
    const page = await loadPage(link('/site.css'), {
      'https://shop.example/site.css': css(`${HIDE_LINK} ${POINTER_CARD}`),
    });
    assert.deepEqual([page.linkReported, page.cardReported], [false, true]);
    assert.deepEqual([page.read, page.unread], [1, 0]);
  });

  it('applies a sheet on another host', async () => {
    const page = await loadPage(link('https://cdn.example.net/site.css'), {
      'https://cdn.example.net/site.css': css(HIDE_LINK),
    });
    assert.equal(page.linkReported, false);
    assert.deepEqual([page.read, page.unread], [1, 0]);
  });

  it('applies a sheet with an http: URL', async () => {
    const page = await loadPage(link('http://cdn.example.net/site.css'), {
      'http://cdn.example.net/site.css': css(HIDE_LINK),
    });
    assert.deepEqual([page.linkReported, page.read, page.unread], [false, 1, 0]);
  });

  it('follows a redirect to an origin that the page names', async () => {
    const page = await loadPage(link('/site.css') + link('https://cdn.example.net/other.css'), {
      'https://shop.example/site.css': {
        status: 302,
        headers: { location: 'https://cdn.example.net/v2/site.css' },
      },
      'https://cdn.example.net/v2/site.css': css(HIDE_LINK),
      'https://cdn.example.net/other.css': css(''),
    });
    assert.equal(page.linkReported, false);
    assert.deepEqual([page.read, page.unread], [2, 0]);
  });

  it('keeps the media of the link, so a print sheet hides nothing on a screen', async () => {
    const page = await loadPage(
      link('/print.css', 'media="print"') + link('/wide.css', 'media="(min-width: 2000px)"'),
      {
        'https://shop.example/print.css': css(HIDE_LINK),
        'https://shop.example/wide.css': css(HIDE_LINK),
      },
    );
    assert.equal(page.linkReported, true);
    assert.deepEqual([page.read, page.unread], [2, 0]);
  });

  it('keeps the order of the sheets: a later sheet wins', async () => {
    const routes = {
      'https://shop.example/hide.css': css(HIDE_LINK),
      'https://shop.example/show.css': css('.vague { display: inline }'),
    };
    const hideLast = await loadPage(link('/show.css') + link('/hide.css'), routes);
    const showLast = await loadPage(link('/hide.css') + link('/show.css'), routes);
    assert.deepEqual([hideLast.linkReported, showLast.linkReported], [false, true]);
  });

  it('keeps a sheet before an inline style that follows it', async () => {
    const page = await loadPage(`${link('/hide.css')}<style>.vague { display: inline }</style>`, {
      'https://shop.example/hide.css': css(HIDE_LINK),
    });
    assert.equal(page.linkReported, true);
  });

  it('sends one request for a sheet that the page names twice', async () => {
    const page = await loadPage(link('/site.css') + link('/site.css#again'), {
      'https://shop.example/site.css': css(HIDE_LINK),
    });
    assert.deepEqual(page.requested, ['https://shop.example/site.css']);
    assert.deepEqual([page.read, page.unread], [2, 0]);
  });

  it('resolves a relative link against the base URL of the page', async () => {
    const page = await loadPage(`<base href="https://shop.example/assets/">${link('site.css')}`, {
      'https://shop.example/assets/site.css': css(HIDE_LINK),
    });
    assert.equal(page.linkReported, false);
  });

  it('does not fetch a sheet that a browser does not apply', async () => {
    const page = await loadPage(
      link('/alt.css', 'title="High contrast"').replace('stylesheet', 'alternate stylesheet') +
        link('/off.css', 'disabled') +
        link('') +
        '<link rel="preload" as="style" href="/later.css">',
      {
        'https://shop.example/alt.css': css(HIDE_LINK),
        'https://shop.example/off.css': css(HIDE_LINK),
        'https://shop.example/later.css': css(HIDE_LINK),
      },
    );
    assert.deepEqual(page.requested, []);
    assert.deepEqual([page.linkReported, page.read, page.unread], [true, 0, 0]);
  });

  it('applies a sheet in <noscript>, as jsdom applies an inline style there', async () => {
    const page = await loadPage(`<noscript>${link('/fallback.css')}</noscript>`, {
      'https://shop.example/fallback.css': css(HIDE_LINK),
    });
    assert.deepEqual([page.linkReported, page.read, page.unread], [false, 1, 0]);
  });
});

describe('style sheets: a sheet that the scan could not read stays unread', () => {
  const unreadable: readonly {
    readonly what: string;
    readonly head: string;
    readonly routes: Parameters<typeof loadPage>[1];
  }[] = [
    { what: 'a response with status 404', head: link('/gone.css'), routes: {} },
    {
      what: 'a response with status 500 and a CSS body',
      head: link('/broken.css'),
      routes: { 'https://shop.example/broken.css': { ...css(HIDE_LINK), status: 500 } },
    },
    {
      what: 'an HTML page in place of a sheet',
      head: link('/soft-404.css'),
      routes: {
        'https://shop.example/soft-404.css': {
          headers: { 'content-type': 'text/html' },
          chunks: [`<style>${HIDE_LINK}</style>`],
        },
      },
    },
    {
      what: 'a response whose type only contains the CSS type',
      head: link('/typed.css'),
      routes: {
        'https://shop.example/typed.css': {
          headers: { 'content-type': 'text/plain; note=text/css' },
          chunks: [HIDE_LINK],
        },
      },
    },
    {
      what: 'a response with no content type',
      head: link('/untyped.css'),
      routes: { 'https://shop.example/untyped.css': { chunks: [HIDE_LINK] } },
    },
    {
      what: 'a transport failure',
      head: link('/reset.css'),
      routes: { 'https://shop.example/reset.css': { throws: new Error('ECONNRESET') } },
    },
    {
      what: 'a redirect with no end',
      head: link('/loop.css'),
      routes: {
        'https://shop.example/loop.css': { status: 302, headers: { location: '/loop.css' } },
      },
    },
  ];

  for (const { what, head, routes } of unreadable) {
    it(what, async () => {
      const page = await loadPage(head, routes);
      assert.deepEqual([page.linkReported, page.read, page.unread], [true, 0, 1]);
    });
  }

  it('applies the sheets that it read when another sheet failed', async () => {
    const page = await loadPage(link('/gone.css') + link('/site.css'), {
      'https://shop.example/site.css': css(HIDE_LINK),
    });
    assert.deepEqual([page.linkReported, page.read, page.unread], [false, 1, 1]);
  });

  it('sends one request for a sheet that fails', async () => {
    const page = await loadPage(link('/reset.css'), {
      'https://shop.example/reset.css': { throws: new Error('ECONNRESET') },
    });
    assert.equal(page.requested.length, 1);
  });
});

describe('style sheets: @import', () => {
  it('follows an import in a sheet of the page, relative to the URL of that sheet', async () => {
    const page = await loadPage(link('https://cdn.example.net/theme/classic.css'), {
      'https://cdn.example.net/theme/classic.css': css(
        '@import url("basic.css"); .x { color: red }',
      ),
      'https://cdn.example.net/theme/basic.css': css(HIDE_LINK),
    });
    assert.equal(page.linkReported, false);
    assert.deepEqual([page.read, page.unread], [2, 0]);
  });

  it('resolves an import against the URL after a redirect', async () => {
    const page = await loadPage(link('/latest.css'), {
      'https://shop.example/latest.css': { status: 301, headers: { location: '/v7/site.css' } },
      'https://shop.example/v7/site.css': css('@import "parts/menu.css";'),
      'https://shop.example/v7/parts/menu.css': css(HIDE_LINK),
    });
    assert.equal(page.linkReported, false);
  });

  it('follows an import in an inline style', async () => {
    const page = await loadPage('<style>@import "/menu.css"; .x { color: red }</style>', {
      'https://shop.example/menu.css': css(HIDE_LINK),
    });
    assert.equal(page.linkReported, false);
    assert.deepEqual([page.read, page.unread], [1, 0]);
  });

  it('puts an imported sheet before the rules of the sheet that imports it', async () => {
    const page = await loadPage(link('/site.css'), {
      'https://shop.example/site.css': css('@import "hide.css"; .vague { display: inline }'),
      'https://shop.example/hide.css': css(HIDE_LINK),
    });
    assert.equal(page.linkReported, true);
  });

  it('keeps the order of two imports: the second one wins', async () => {
    const page = await loadPage(link('/site.css'), {
      'https://shop.example/site.css': css('@import "show.css"; @import "hide.css";'),
      'https://shop.example/show.css': css('.vague { display: inline }'),
      'https://shop.example/hide.css': css(HIDE_LINK),
    });
    assert.equal(page.linkReported, false);
  });

  it('finds an import after an @layer statement', async () => {
    const page = await loadPage(link('/site.css'), {
      'https://shop.example/site.css': css('@layer reset, theme; @import "hide.css";'),
      'https://shop.example/hide.css': css(HIDE_LINK),
    });
    assert.equal(page.linkReported, false);
  });

  it('keeps the media of an import', async () => {
    const page = await loadPage(link('/site.css'), {
      'https://shop.example/site.css': css('@import "hide.css" print;'),
      'https://shop.example/hide.css': css(HIDE_LINK),
    });
    assert.deepEqual([page.linkReported, page.read, page.unread], [true, 2, 0]);
  });

  it('keeps the media of the link for the sheets that its sheet imports', async () => {
    const page = await loadPage(link('/print.css', 'media="print"'), {
      'https://shop.example/print.css': css('@import "hide.css";'),
      'https://shop.example/hide.css': css(HIDE_LINK),
    });
    assert.deepEqual([page.linkReported, page.read, page.unread], [true, 2, 0]);
  });

  it('does not follow an import in an imported sheet, and counts it', async () => {
    const page = await loadPage(link('/site.css'), {
      'https://shop.example/site.css': css('@import "one.css";'),
      'https://shop.example/one.css': css('@import "two.css"; @import "three.css";'),
      'https://shop.example/two.css': css(HIDE_LINK),
      'https://shop.example/three.css': css(HIDE_LINK),
    });
    assert.deepEqual(page.requested, [
      'https://shop.example/site.css',
      'https://shop.example/one.css',
    ]);
    assert.deepEqual([page.linkReported, page.read, page.unread], [true, 2, 2]);
  });

  const notExpressible: readonly {
    readonly what: string;
    readonly rule: string;
    readonly media: string;
  }[] = [
    { what: 'a cascade layer', rule: '@import "hide.css" layer(theme);', media: '' },
    {
      what: 'a supports condition',
      rule: '@import "hide.css" supports(display: grid);',
      media: '',
    },
    {
      what: 'a media list, in a sheet whose link has one too',
      rule: '@import "hide.css" screen;',
      media: 'media="(min-width: 100px)"',
    },
  ];
  for (const { what, rule, media } of notExpressible) {
    it(`does not fetch an import with ${what}, and counts it`, async () => {
      const page = await loadPage(link('/site.css', media), {
        'https://shop.example/site.css': css(rule),
        'https://shop.example/hide.css': css(HIDE_LINK),
      });
      assert.deepEqual(page.requested, ['https://shop.example/site.css']);
      assert.deepEqual([page.linkReported, page.read, page.unread], [true, 1, 1]);
    });
  }

  it('leaves no import rule in jsdom, because jsdom reads each one again for each element', async () => {
    const page = await loadPage(
      `<style>@layer a, b; @import "/gone.css"; @import "/hide.css" layer(a); .x { color: red }</style>${link('/site.css')}`,
      {
        'https://shop.example/site.css': css('@import "one.css"; @import "gone.css";'),
        'https://shop.example/one.css': css(`@import "two.css"; ${HIDE_LINK}`),
      },
    );
    const kinds = [...page.doc.styleSheets].map((sheet) =>
      [...sheet.cssRules].map((rule) => rule.constructor.name).join(' '),
    );
    assert.deepEqual(kinds, ['CSSLayerStatementRule CSSStyleRule', 'CSSStyleRule', '']);
    assert.deepEqual([page.linkReported, page.read, page.unread], [false, 2, 4]);
  });

  it('reads no import from a style element that has no CSS sheet in jsdom', async () => {
    const page = await loadPage(
      '<style type="text/plain">@import "/hide.css";</style>',
      { 'https://shop.example/hide.css': css(HIDE_LINK) },
      { body: '<svg><style>@import "/hide.css";</style></svg>' },
    );
    assert.deepEqual([page.requested.length, page.read, page.unread], [0, 0, 0]);
  });

  it('counts an import that failed', async () => {
    const page = await loadPage('<style>@import "/gone.css";</style>', {});
    assert.deepEqual([page.read, page.unread], [0, 1]);
  });
});

describe('style sheets: the count when the scan reads no sheet', () => {
  it('counts the links that a browser applies and the imports of inline styles', () => {
    const dom = new JSDOM(
      `<head>${link('/a.css')}<link rel="preload stylesheet" href="/b.css">` +
        '<style>@import url("/c.css"); .menu { display: none }</style>' +
        `<link rel="icon" href="/i.png">${link('/off.css', 'disabled')}` +
        `<noscript>${link('/n.css')}</noscript></head>`,
      { url: 'https://shop.example/' },
    );
    assert.equal(countStyleSheets(dom.window.document as unknown as Document), 4);
  });
});
