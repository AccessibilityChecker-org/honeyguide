/**
 * The `sitemap` check reads the sitemap: the URLs robots.txt declares first,
 * then `/sitemap.xml`, one level of a sitemap index, and a sample of the
 * listed pages.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { ReadinessCheck } from '../../src/readiness/types.js';
import type { ReadinessOptions } from '../../src/readiness/index.js';
import { requireCheck, routedFetch, scanWithFetch, type Routes } from '../support/readiness.js';

const SITE = 'https://s.example';

const HOME = `<html lang="en"><head><title>Site</title></head><body><main><h1>Site</h1>
  <p>${'Server-rendered copy. '.repeat(30)}</p></main></body></html>`;

const PAGE = (title: string): { headers: Record<string, string>; chunks: string[] } => ({
  headers: { 'content-type': 'text/html' },
  chunks: [
    `<html lang="en"><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`,
  ],
});

const XML = { 'content-type': 'application/xml' };

const urlset = (urls: readonly string[]): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
  urls.map((url) => `  <url><loc>${url}</loc></url>\n`).join('') +
  '</urlset>\n';

const sitemapIndex = (urls: readonly string[]): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
  urls.map((url) => `  <sitemap><loc>${url}</loc></sitemap>\n`).join('') +
  '</sitemapindex>\n';

const robots = (...sitemaps: string[]): { headers: Record<string, string>; chunks: string[] } => ({
  headers: { 'content-type': 'text/plain' },
  chunks: ['User-agent: *\nAllow: /\n' + sitemaps.map((url) => `Sitemap: ${url}\n`).join('')],
});

const NOT_FOUND = { status: 404, headers: { 'content-type': 'text/html' }, chunks: ['nope'] };

interface Scan {
  readonly check: ReadinessCheck;
  readonly requested: readonly string[];
}

const scan = async (routes: Routes, options: Partial<ReadinessOptions> = {}): Promise<Scan> => {
  const routed = routedFetch({
    '/': { headers: { 'content-type': 'text/html' }, chunks: [HOME] },
    ...routes,
  });
  const report = await scanWithFetch(SITE, routed.fetch, { uaProbes: false, ...options });
  return {
    check: requireCheck(report, 'sitemap'),
    requested: routed.requests.map((request) => request.url),
  };
};

describe('sitemap: a sitemap index declared in robots.txt', () => {
  const routes: Routes = {
    '/robots.txt': robots(`${SITE}/sitemap_index.xml`),
    '/sitemap_index.xml': {
      headers: XML,
      chunks: [sitemapIndex([`${SITE}/sitemaps/pages.xml`, `${SITE}/sitemaps/posts.xml`])],
    },
    '/sitemaps/pages.xml': {
      headers: XML,
      chunks: [urlset([`${SITE}/one`, `${SITE}/two`, `${SITE}/three`, `${SITE}/four`])],
    },
    '/one': PAGE('One'),
    '/two': PAGE('Two'),
    '/three': PAGE('Three'),
    '/four': PAGE('Four'),
  };

  it('passes, at a path other than /sitemap.xml', async () => {
    const { check } = await scan(routes);
    assert.equal(check.status, 'pass', check.evidence);
    assert.match(check.evidence, /sitemap_index\.xml/);
    assert.match(check.evidence, /index/);
  });

  it('reads one child sitemap and requests three of the listed URLs', async () => {
    const { requested } = await scan(routes);
    assert.ok(requested.includes(`${SITE}/sitemap_index.xml`));
    assert.ok(requested.includes(`${SITE}/sitemaps/pages.xml`));
    // The first child already lists enough URLs, so the second is not read.
    assert.ok(!requested.includes(`${SITE}/sitemaps/posts.xml`));
    const pages = [`${SITE}/one`, `${SITE}/two`, `${SITE}/three`, `${SITE}/four`];
    assert.equal(pages.filter((url) => requested.includes(url)).length, 3);
  });
});

describe('sitemap: an HTML page where the sitemap should be', () => {
  const html = { headers: { 'content-type': 'text/html' }, chunks: [HOME] };

  it('fails when /sitemap.xml answers 200 with an HTML page', async () => {
    const { check } = await scan({ '/robots.txt': robots(), '/sitemap.xml': html });
    assert.equal(check.status, 'fail', check.evidence);
    assert.match(check.evidence, /HTML/);
  });

  it('fails when the declared sitemap is an HTML page', async () => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': html,
    });
    assert.equal(check.status, 'fail', check.evidence);
  });
});

describe('sitemap: what the listed URLs say', () => {
  it('is partial when a listed URL does not answer', async () => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': { headers: XML, chunks: [urlset([`${SITE}/one`, `${SITE}/gone`])] },
      '/one': PAGE('One'),
      '/gone': NOT_FOUND,
    });
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(check.evidence, /\/gone/);
  });

  it('is partial when the sitemap lists no URLs', async () => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': { headers: XML, chunks: [urlset([])] },
    });
    assert.equal(check.status, 'partial', check.evidence);
  });

  it('is partial when only /sitemap.xml works and robots.txt does not declare it', async () => {
    const { check } = await scan({
      '/robots.txt': robots(),
      '/sitemap.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
      '/one': PAGE('One'),
    });
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(check.evidence, /not declared/);
  });

  it('falls back to /sitemap.xml when the declared URL is missing', async () => {
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/missing.xml`),
      '/sitemap.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
      '/one': PAGE('One'),
    });
    assert.ok(requested.includes(`${SITE}/missing.xml`));
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(check.evidence, /missing\.xml/);
  });

  it('does not request listed URLs on another origin', async () => {
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': {
        headers: XML,
        chunks: [urlset(['https://elsewhere.example/a', `${SITE}/one`])],
      },
      '/one': PAGE('One'),
    });
    assert.ok(!requested.some((url) => url.startsWith('https://elsewhere.example')));
    assert.equal(check.status, 'pass', check.evidence);
  });
});

describe('sitemap: XML details', () => {
  it('reads CDATA, entities and a namespace prefix', async () => {
    const body =
      '<?xml version="1.0"?>\n<!-- a CMS comment -->\n' +
      '<sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">' +
      `<sm:url><sm:loc><![CDATA[${SITE}/one]]></sm:loc></sm:url>` +
      `<sm:url><sm:loc>${SITE}/two?a=1&amp;b=2</sm:loc></sm:url>` +
      '</sm:urlset>';
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': { headers: XML, chunks: [body] },
      '/one': PAGE('One'),
      '/two': PAGE('Two'),
    });
    assert.equal(check.status, 'pass', check.evidence);
    assert.ok(requested.includes(`${SITE}/two?a=1&b=2`), requested.join('\n'));
  });
});

describe('sitemap: control characters in a loc', () => {
  // A C0 or C1 control character, which a terminal can read as an escape sequence.
  const hasControl = (text: string): boolean =>
    Array.from({ length: text.length }, (_, index) => text.charCodeAt(index)).some(
      (code) => code <= 0x1f || (code >= 0x7f && code <= 0x9f),
    );

  const evidenceOf = async (sitemap: string, routes: Routes = {}): Promise<string> => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': { headers: XML, chunks: [sitemap] },
      '/one': PAGE('One'),
      ...routes,
    });
    return check.evidence;
  };

  it('keeps a character reference to ESC out of the evidence', async () => {
    const evidence = await evidenceOf(urlset([`${SITE}/one`, `${SITE}/red&#x1b;[31m&#x9b;0m`]));
    assert.match(evidence, /red/);
    assert.ok(!hasControl(evidence), JSON.stringify(evidence));
  });

  it('keeps a raw ESC in CDATA out of the evidence', async () => {
    const evidence = await evidenceOf(
      urlset([`${SITE}/one`, `<![CDATA[${SITE}/red\u001b[31m\u009b0m]]>`]),
    );
    assert.match(evidence, /red/);
    assert.ok(!hasControl(evidence), JSON.stringify(evidence));
  });

  it('keeps a control character in a child sitemap URL out of the evidence', async () => {
    const evidence = await evidenceOf(sitemapIndex([`${SITE}/red&#x1b;[31m.xml`]));
    assert.match(evidence, /red/);
    assert.ok(!hasControl(evidence), JSON.stringify(evidence));
  });
});

describe('sitemap: bounds', () => {
  it('reads a bounded count of child sitemaps from a large index', async () => {
    const children = Array.from({ length: 20 }, (_, index) => `${SITE}/child-${index}.xml`);
    const routes: Record<string, unknown> = {
      '/robots.txt': robots(`${SITE}/index.xml`),
      '/index.xml': { headers: XML, chunks: [sitemapIndex(children)] },
    };
    // Every child is empty, so a reader without a cap would read all twenty.
    for (const child of children) {
      routes[new URL(child).pathname] = { headers: XML, chunks: [urlset([])] };
    }
    const { check, requested } = await scan(routes as Routes);
    const read = children.filter((url) => requested.includes(url));
    assert.ok(read.length >= 1 && read.length <= 3, `read ${read.length} child sitemaps`);
    assert.equal(check.status, 'partial', check.evidence);
  });

  it('says why an index gave no URLs when its child sitemaps are missing', async () => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/index.xml`),
      '/index.xml': { headers: XML, chunks: [sitemapIndex([`${SITE}/gone.xml`])] },
      '/gone.xml': NOT_FOUND,
    });
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(check.evidence, /gone\.xml: HTTP 404/);
  });

  it('reads a bounded count of the sitemaps robots.txt declares', async () => {
    const declared = Array.from({ length: 10 }, (_, index) => `${SITE}/declared-${index}.xml`);
    const { check, requested } = await scan({ '/robots.txt': robots(...declared) });
    const read = declared.filter((url) => requested.includes(url));
    assert.ok(read.length <= 3, `read ${read.length} declared sitemaps`);
    assert.equal(check.status, 'fail', check.evidence);
  });

  it('reports a gzip sitemap file as declared but not read', async () => {
    // The HTTP client decodes a gzip Content-Encoding, but not a .gz file.
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml.gz`),
      '/sitemap.xml.gz': {
        headers: { 'content-type': 'application/gzip' },
        chunks: [new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00])],
      },
    });
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(check.evidence, /gzip/);
  });

  it('is unmeasured, not failed, when the request budget refused the sitemap', async () => {
    // The sitemap request waits for robots.txt, so it joins the queue after the
    // first wave. This budget covers that wave and nothing after it.
    const { check, requested } = await scan(
      {
        '/robots.txt': robots(`${SITE}/sitemap.xml`),
        '/sitemap.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
      },
      { maxRequests: 28 },
    );
    assert.ok(!requested.includes(`${SITE}/sitemap.xml`), 'the budget should refuse the sitemap');
    assert.equal(check.status, 'na', check.evidence);
    assert.equal(check.unmeasured, true);
  });
});

describe('sitemap: what robots.txt declares', () => {
  it('resolves a relative Sitemap: line against the origin', async () => {
    const { check, requested } = await scan({
      '/robots.txt': robots('/sitemap.xml'),
      '/sitemap.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
      '/one': PAGE('One'),
    });
    assert.ok(requested.includes(`${SITE}/sitemap.xml`));
    assert.equal(check.status, 'pass', check.evidence);
    assert.notEqual(check.unmeasured, true);
  });

  it('grades the readable sitemap when the URL policy refuses another declared one', async () => {
    const { check } = await scan({
      '/robots.txt': robots('http://127.0.0.1/sitemap.xml', `${SITE}/real.xml`),
      '/real.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
      '/one': PAGE('One'),
    });
    assert.equal(check.status, 'pass', check.evidence);
    assert.notEqual(check.unmeasured, true);
  });

  it('requests a sitemap that robots.txt declares twice only once', async () => {
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`, `${SITE}/sitemap.xml`),
      '/sitemap.xml': NOT_FOUND,
    });
    assert.equal(requested.filter((url) => url === `${SITE}/sitemap.xml`).length, 1);
    assert.match(check.evidence, /declares 1 sitemap/);
  });

  it('fails, not partial, when a missing sitemap has gzip in its URL', async () => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap-gzip.xml`),
      '/sitemap-gzip.xml': NOT_FOUND,
      '/sitemap.xml': NOT_FOUND,
    });
    assert.equal(check.status, 'fail', check.evidence);
  });

  it('requests the declared sitemaps in parallel', async () => {
    const declared = [0, 1, 2].map((index) => `${SITE}/declared-${index}.xml`);
    const routed = routedFetch({
      '/': { headers: { 'content-type': 'text/html' }, chunks: [HOME] },
      '/robots.txt': robots(...declared),
      '/declared-0.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
      '/declared-1.xml': NOT_FOUND,
      '/declared-2.xml': NOT_FOUND,
      '/one': PAGE('One'),
    });
    // Each declared sitemap answers only after all of them were requested, so a
    // reader that waits for one answer before the next request times out.
    let release: () => void = () => undefined;
    const allRequested = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Set<string>();
    const gated = (async (input: string, init: RequestInit) => {
      if (!declared.includes(input)) return routed.fetch(input, init);
      started.add(input);
      if (started.size === declared.length) release();
      const abort = new Promise<never>((_, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      });
      await Promise.race([allRequested, abort]);
      return routed.fetch(input, init);
    }) as unknown as typeof fetch;
    const report = await scanWithFetch(SITE, gated, { uaProbes: false, timeoutMs: 1_000 });
    const check = requireCheck(report, 'sitemap');
    assert.equal(check.status, 'pass', check.evidence);
  });
});

describe('sitemap: child sitemaps of an index', () => {
  it('does not request a child sitemap on another origin', async () => {
    const { requested } = await scan({
      '/robots.txt': robots(`${SITE}/i.xml`),
      '/i.xml': {
        headers: XML,
        chunks: [sitemapIndex(['https://other.example/x.xml', `${SITE}/pages.xml`])],
      },
      '/pages.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
      '/one': PAGE('One'),
    });
    assert.ok(!requested.some((url) => url.startsWith('https://other.example')));
    assert.ok(requested.includes(`${SITE}/pages.xml`));
  });
});
