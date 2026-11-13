/**
 * The request rules for the style sheets of `honeyguide --dom`.
 *
 * A sheet URL comes from the scanned page, so it is hostile input. Each test
 * gives the loader a page that a hostile site can serve, and reads the
 * requests that reached the transport.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'vitest';

import { main } from '../../src/cli/main.js';
import {
  MAX_OTHER_ORIGINS,
  MAX_STYLE_SHEETS,
  MAX_STYLE_SHEET_BYTES,
  MAX_STYLE_SHEET_TOTAL_BYTES,
} from '../../src/cli/style-sheets.js';
import type { FetchLike } from '../../src/net/http-client.js';
import { BUILT_DOM_WORKER } from '../support/dom-worker.js';
import { routedFetch } from '../support/readiness.js';
import { HIDE_LINK, POINTER_CARD, css, loadPage } from '../support/style-sheets.js';

const link = (href: string): string => `<link rel="stylesheet" href="${href}">`;

describe('style sheets: no request to an address that the URL policy refuses', () => {
  const refused: readonly string[] = [
    'http://10.0.0.5/admin.css',
    'http://127.0.0.1:8080/local.css',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/local.css',
    'http://localhost/local.css',
    'https://intranet.example.net/site.css',
    'https://user:secret@cdn.example.net/site.css',
    'file:///etc/passwd',
    'ftp://cdn.example.net/site.css',
    `data:text/css,${encodeURIComponent(HIDE_LINK)}`,
    'javascript:void(0)',
    'https://exa mple.net/site.css',
  ];

  for (const href of refused) {
    it(`a link to ${href.slice(0, 44)}`, async () => {
      const page = await loadPage(
        link(href),
        {},
        { dns: { 'intranet.example.net': ['10.0.0.5'] } },
      );
      assert.deepEqual(page.requested, []);
      assert.deepEqual([page.linkReported, page.read, page.unread], [true, 0, 1]);
    });
  }

  it('an import of a private address in a public sheet', async () => {
    const page = await loadPage(link('https://cdn.example.net/site.css'), {
      'https://cdn.example.net/site.css': css('@import "http://10.0.0.5/admin.css";'),
    });
    assert.deepEqual(page.requested, ['https://cdn.example.net/site.css']);
    assert.deepEqual([page.read, page.unread], [1, 1]);
  });

  it('a redirect from a public sheet URL to a private address', async () => {
    const page = await loadPage(link('/site.css'), {
      'https://shop.example/site.css': {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      },
      'http://169.254.169.254/latest/meta-data/': css(HIDE_LINK),
    });
    assert.deepEqual(page.requested, ['https://shop.example/site.css']);
    assert.deepEqual([page.linkReported, page.read, page.unread], [true, 0, 1]);
  });

  it('a host with one private address among its DNS answers', async () => {
    const page = await loadPage(
      link('https://rebind.example.net/site.css'),
      { 'https://rebind.example.net/site.css': css(HIDE_LINK) },
      { dns: { 'rebind.example.net': ['93.184.216.34', '192.168.1.10'] } },
    );
    assert.deepEqual(page.requested, []);
    assert.equal(page.unread, 1);
  });
});

describe('style sheets: the hosts that get a request', () => {
  it('sends requests to a limited number of origins other than the page', async () => {
    const hosts = Array.from(
      { length: MAX_OTHER_ORIGINS + 3 },
      (_unused, index) => `h${index}.example.net`,
    );
    const routes = Object.fromEntries(hosts.map((host) => [`https://${host}/a.css`, css('')]));
    const page = await loadPage(
      link('/own.css') + hosts.map((host) => link(`https://${host}/a.css`)).join(''),
      { ...routes, 'https://shop.example/own.css': css('') },
    );
    assert.deepEqual(
      page.requested.map((url) => new URL(url).host).sort(),
      ['shop.example', ...hosts.slice(0, MAX_OTHER_ORIGINS)].sort(),
    );
    assert.deepEqual([page.read, page.unread], [MAX_OTHER_ORIGINS + 1, 3]);
  });

  it('counts another port of the page host as another origin', async () => {
    const ports = Array.from({ length: MAX_OTHER_ORIGINS + 2 }, (_unused, index) => 8000 + index);
    const page = await loadPage(
      ports.map((port) => link(`https://shop.example:${port}/a.css`)).join(''),
      {},
    );
    assert.equal(page.requested.length, MAX_OTHER_ORIGINS);
  });

  it('gives no place in the origin limit to a URL that the scan cannot fetch', async () => {
    const hosts = Array.from(
      { length: MAX_OTHER_ORIGINS },
      (_unused, index) => `h${index}.example.net`,
    );
    const page = await loadPage(
      hosts.map((host) => link(`ftp://files.${host}/a.css`)).join('') +
        hosts.map((host) => link(`https://${host}/a.css`)).join(''),
      Object.fromEntries(hosts.map((host) => [`https://${host}/a.css`, css('')])),
    );
    assert.deepEqual([page.read, page.unread], [MAX_OTHER_ORIGINS, MAX_OTHER_ORIGINS]);
  });

  it('does not follow a redirect to an origin that the page does not name', async () => {
    const page = await loadPage(link('/site.css'), {
      'https://shop.example/site.css': {
        status: 302,
        headers: { location: 'https://elsewhere.example.org/site.css' },
      },
      'https://elsewhere.example.org/site.css': css(HIDE_LINK),
    });
    assert.deepEqual(page.requested, ['https://shop.example/site.css']);
    assert.deepEqual([page.linkReported, page.read, page.unread], [true, 0, 1]);
  });

  it('applies the origin limit to imports', async () => {
    const hosts = Array.from(
      { length: MAX_OTHER_ORIGINS + 2 },
      (_unused, index) => `i${index}.example.net`,
    );
    const page = await loadPage(link('/site.css'), {
      'https://shop.example/site.css': css(
        hosts.map((host) => `@import "https://${host}/a.css";`).join(''),
      ),
    });
    assert.equal(page.requested.length, 1 + MAX_OTHER_ORIGINS);
    assert.equal(page.unread, hosts.length);
  });

  it('sends a GET with no body, and follows no redirect in the transport', async () => {
    const page = await loadPage(link('https://cdn.example.net/site.css'), {
      'https://cdn.example.net/site.css': css(HIDE_LINK),
    });
    const [request] = page.requests;
    assert.deepEqual(
      [request?.method, request?.body, request?.redirect],
      ['GET', undefined, 'manual'],
    );
    assert.deepEqual(request?.headers, {
      accept: 'text/css,*/*;q=0.1',
      'user-agent': 'honeyguide-test',
    });
  });
});

describe('style sheets: the number and the size of the sheets', () => {
  it('sends a limited number of requests for a page with thousands of links', async () => {
    const count = 5_000;
    const head = Array.from({ length: count }, (_unused, index) => link(`/s${index}.css`)).join('');
    const page = await loadPage(head, {});
    assert.equal(page.requested.length, MAX_STYLE_SHEETS);
    assert.deepEqual([page.read, page.unread], [0, count]);
  });

  it('gives jsdom a limited number of copies of a sheet that the page names 5,000 times', async () => {
    const page = await loadPage(link('/site.css').repeat(5_000), {
      'https://shop.example/site.css': css(HIDE_LINK),
    });
    assert.deepEqual(page.requested, ['https://shop.example/site.css']);
    assert.deepEqual([page.read, page.unread], [MAX_STYLE_SHEETS, 5_000 - MAX_STYLE_SHEETS]);
    assert.equal(page.doc.querySelectorAll('style').length, MAX_STYLE_SHEETS);
  });

  it('gives jsdom a limited number of bytes when the page names one large sheet many times', async () => {
    const threeMebibytes = `/*${'x'.repeat(3 * 1024 * 1024)}*/`;
    const page = await loadPage(link('/large.css').repeat(3) + link('/site.css'), {
      'https://shop.example/large.css': css(
        `@import "large.css"; @import "large.css";${threeMebibytes}`,
      ),
      'https://shop.example/site.css': css(HIDE_LINK),
    });
    assert.equal(page.requested.length, 2);
    // Two copies of the large sheet are 6 MiB, and the small sheet fits after them.
    assert.deepEqual([page.linkReported, page.read], [false, 3]);
    assert.equal(page.doc.querySelectorAll('style').length, 3);
  });

  it('counts imports and links against the same limit', async () => {
    const imports = Array.from({ length: 300 }, (_unused, index) => `@import "/i${index}.css";`);
    const page = await loadPage(`<style>${imports.join('')}</style>${link('/site.css')}`, {
      'https://shop.example/site.css': css(imports.slice(0, 100).join('').replaceAll('/i', '/j')),
    });
    assert.equal(page.requested.length, MAX_STYLE_SHEETS);
    assert.deepEqual([page.read, page.unread], [1, 400]);
  });

  it('stops at the size limit of one sheet and does not apply the part that it read', async () => {
    const page = await loadPage(link('/endless.css') + link('/site.css'), {
      'https://shop.example/endless.css': {
        headers: { 'content-type': 'text/css' },
        chunks: [HIDE_LINK],
        infinite: true,
      },
      'https://shop.example/site.css': css(POINTER_CARD),
    });
    assert.deepEqual([page.linkReported, page.cardReported], [true, true]);
    assert.deepEqual([page.read, page.unread], [1, 1]);
  });

  it('applies a sheet of exactly the size limit and refuses one byte more', async () => {
    const padding = (extra: number): string =>
      `${HIDE_LINK}/*${'x'.repeat(MAX_STYLE_SHEET_BYTES - HIDE_LINK.length - 4 + extra)}*/`;
    const atLimit = await loadPage(link('/a.css'), {
      'https://shop.example/a.css': css(padding(0)),
    });
    const over = await loadPage(link('/a.css'), { 'https://shop.example/a.css': css(padding(1)) });
    assert.deepEqual([atLimit.linkReported, atLimit.unread], [false, 0]);
    assert.deepEqual([over.linkReported, over.unread], [true, 1]);
  });

  it('gives jsdom sheets of exactly the size limit of one page', async () => {
    const half = `/*${'x'.repeat(MAX_STYLE_SHEET_TOTAL_BYTES / 2 - 4)}*/`;
    const routes = {
      'https://shop.example/a.css': css(half),
      'https://shop.example/b.css': css(half),
      'https://shop.example/c.css': css('x'),
    };
    const atLimit = await loadPage(link('/a.css') + link('/b.css'), routes);
    const over = await loadPage(link('/c.css') + link('/a.css') + link('/b.css'), routes);
    assert.deepEqual([atLimit.read, atLimit.unread], [2, 0]);
    assert.deepEqual([over.read, over.unread], [2, 1]);
  });

  it('leaves a sheet unread when the byte budget of the scan ends inside it', async () => {
    const big = `/*${'x'.repeat(300_000)}*/`;
    const page = await loadPage(
      link('/one.css') + link('/two.css') + link('/three.css'),
      {
        'https://shop.example/one.css': css(big),
        'https://shop.example/two.css': css(big),
        'https://shop.example/three.css': css(`${big}${HIDE_LINK}`),
      },
      { maxTotalBytes: 700_000 },
    );
    assert.equal(page.read + page.unread, 3);
    assert.ok(page.unread >= 1, 'three sheets of 300 kB fit in 700 kB');
    assert.equal(page.linkReported, true);
  });

  it('leaves the sheets unread when the request budget of the scan is spent', async () => {
    const head = Array.from({ length: 10 }, (_unused, index) => link(`/s${index}.css`)).join('');
    const routes = Object.fromEntries(
      Array.from({ length: 10 }, (_unused, index) => [
        `https://shop.example/s${index}.css`,
        css(''),
      ]),
    );
    const page = await loadPage(head, routes, { maxRequests: 4 });
    assert.equal(page.requested.length, 4);
    assert.deepEqual([page.read, page.unread], [4, 6]);
  });

  it('leaves a sheet unread when its body does not arrive in the request timeout', async () => {
    const stalled: FetchLike = async (url) => {
      const body = new ReadableStream<Uint8Array>({
        pull: () => new Promise<void>(() => undefined),
      });
      const response = new Response(body, { headers: { 'content-type': 'text/css' } });
      Object.defineProperty(response, 'url', { value: url });
      return response;
    };
    const page = await loadPage(link('/slow.css'), {}, { fetch: stalled, requestTimeoutMs: 50 });
    assert.deepEqual([page.read, page.unread], [0, 1]);
  });

  it('refuses a sheet with more @import rules than jsdom parses in linear time', async () => {
    const page = await loadPage(link('/imports.css') + link('/escaped.css'), {
      'https://shop.example/imports.css': css(`${'@import "a.css";'.repeat(101)}${HIDE_LINK}`),
      'https://shop.example/escaped.css': css(`${'@\\69mport "a.css";'.repeat(101)}${HIDE_LINK}`),
    });
    assert.deepEqual(page.requested.length, 2);
    assert.deepEqual([page.linkReported, page.read, page.unread], [true, 0, 2]);
  });

  it('applies a sheet with as many @import rules as the limit', async () => {
    const page = await loadPage(link('/imports.css'), {
      'https://shop.example/imports.css': css(`${'@import "a.css";'.repeat(100)}${HIDE_LINK}`),
    });
    assert.deepEqual([page.linkReported, page.read, page.unread], [false, 1, 100]);
  });
});

describe('style sheets: jsdom itself sends no request', () => {
  it('leaves a local server untouched when the page names it in every kind of element', async () => {
    let hits = 0;
    const server = createServer((_request, response) => {
      hits += 1;
      response.end(HIDE_LINK);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const home =
        `<html lang="en"><head><title>t</title><link rel="stylesheet" href="${local}/a.css">` +
        `<style>@import "${local}/b.css";</style><script src="${local}/c.js"></script></head>` +
        `<body><img src="${local}/d.png" alt="d"><iframe src="${local}/e.html"></iframe>` +
        '<a class="vague" href="/more">click here</a></body></html>';
      const stub = routedFetch({
        '/': { headers: { 'content-type': 'text/html' }, chunks: [home] },
      });
      const out: string[] = [];
      const code = await main(
        [
          'http://127.0.0.1:8080',
          '--dom',
          '--json',
          '--fail-on=0',
          '--allow-private-addresses',
          '--no-ua-probes',
        ],
        {
          output: { log: (line) => out.push(line), error: () => undefined },
          fetch: stub.fetch,
          domWorker: { url: BUILT_DOM_WORKER },
        },
      );
      assert.equal(code, 0);
      const dom = (JSON.parse(out.join('\n')) as { dom: { unreadStyleSheets: number } }).dom;
      // The stub transport answers 404 for both sheets, so both stay unread.
      assert.equal(dom.unreadStyleSheets, 2);
      assert.ok(stub.requests.some((request) => request.url === `${local}/a.css`));
      assert.equal(hits, 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
