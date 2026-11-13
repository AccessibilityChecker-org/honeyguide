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

  it('passes at a path other than /sitemap.xml, and reads one child sitemap and three URLs', async () => {
    const { check, requested } = await scan(routes);
    assert.equal(check.status, 'pass', check.evidence);
    assert.match(check.evidence, /sitemap_index\.xml \(a sitemap index\)/);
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
    assert.match(check.evidence, /^no Sitemap: line in robots\.txt: /);
  });

  it('names an HTML page by its root element, also under an XML content type', async () => {
    const page = `<!DOCTYPE html>\n${HOME}`;
    const { check } = await scan({
      '/robots.txt': robots(),
      '/sitemap.xml': { headers: XML, chunks: [page] },
    });
    assert.equal(check.status, 'fail', check.evidence);
    assert.match(check.evidence, /an HTML page, not an XML sitemap/);
  });

  it('names an HTML answer by its content type when the body has no markup', async () => {
    const { check } = await scan({
      '/robots.txt': robots(),
      '/sitemap.xml': { headers: { 'content-type': 'text/html' }, chunks: ['Coming soon'] },
    });
    assert.equal(check.status, 'fail', check.evidence);
    assert.match(check.evidence, /an HTML page, not an XML sitemap/);
  });

  it('reads a sitemap that the server labels as text/html', async () => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': {
        headers: { 'content-type': 'text/html; charset=utf-8' },
        chunks: [urlset([`${SITE}/one`])],
      },
      '/one': PAGE('One'),
    });
    assert.equal(check.status, 'pass', check.evidence);
  });
});

describe('sitemap: XML that is not a sitemap', () => {
  const bodies: readonly (readonly [string, string])[] = [
    ['an RSS feed', '<?xml version="1.0"?>\n<rss version="2.0"><channel></channel></rss>'],
    ['a prolog only', '<?xml version="1.0" encoding="UTF-8"?>\n'],
    [
      'a comment that never closes',
      `<!-- build 42 ${urlset([`${SITE}/one`]).replace('<?xml version="1.0" encoding="UTF-8"?>', '')}`,
    ],
  ];

  for (const [name, body] of bodies) {
    it(`fails on ${name}`, async () => {
      const { check, requested } = await scan({
        '/robots.txt': robots(),
        '/sitemap.xml': { headers: XML, chunks: [body] },
        '/one': PAGE('One'),
      });
      assert.equal(check.status, 'fail', check.evidence);
      assert.match(check.evidence, /not an XML sitemap \(no <urlset> or <sitemapindex> root\)/);
      assert.ok(!requested.includes(`${SITE}/one`));
    });
  }
});

describe('sitemap: what the listed URLs say', () => {
  it('is partial when a listed URL does not answer', async () => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': {
        headers: XML,
        chunks: [urlset([`${SITE}/one`, `${SITE}/gone`, `${SITE}/lost`])],
      },
      '/one': PAGE('One'),
      '/gone': NOT_FOUND,
      '/lost': NOT_FOUND,
    });
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(
      check.evidence,
      /2 of 3 sampled URLs did not answer: \S+\/gone \(HTTP 404\), \S+\/lost \(HTTP 404\)$/,
    );
  });

  it('is partial when the sitemap lists no URLs', async () => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': { headers: XML, chunks: [urlset([])] },
    });
    assert.equal(check.status, 'partial', check.evidence);
    assert.equal(check.evidence, `${SITE}/sitemap.xml lists no URLs`);
  });

  it('names the sitemap it read, without calling a plain sitemap an index', async () => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
      '/one': PAGE('One'),
    });
    assert.equal(
      check.evidence,
      `declared in robots.txt: ${SITE}/sitemap.xml, 1 of 1 sampled URLs answer`,
    );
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

  it('falls back to /sitemap.xml when the declared URLs are missing', async () => {
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/missing.xml`, `${SITE}/absent.xml`),
      '/sitemap.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
      '/one': PAGE('One'),
    });
    assert.ok(requested.includes(`${SITE}/missing.xml`));
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(check.evidence, /; \S+\/missing\.xml: HTTP 404; \S+\/absent\.xml: HTTP 404$/);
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

  it('samples listed URLs on the origin that the homepage redirects to', async () => {
    const www = 'https://www.s.example';
    const routed = routedFetch({
      '/': { headers: { 'content-type': 'text/html' }, chunks: [HOME] },
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': { headers: XML, chunks: [urlset([`${www}/one`, `${SITE}/two`])] },
      '/one': PAGE('One'),
      '/two': PAGE('Two'),
    });
    const redirecting = (async (input: string, init: RequestInit) => {
      if (new URL(input).href === `${SITE}/`) {
        return new Response(null, { status: 301, headers: { location: `${www}/` } });
      }
      return routed.fetch(input, init);
    }) as unknown as typeof fetch;
    const report = await scanWithFetch(SITE, redirecting, { uaProbes: false });
    const requested = routed.requests.map((request) => request.url);
    assert.ok(requested.includes(`${www}/one`), requested.join('\n'));
    assert.ok(requested.includes(`${SITE}/two`), requested.join('\n'));
    assert.equal(requireCheck(report, 'sitemap').status, 'pass');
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
    assert.ok(requested.includes(`${SITE}/one`), requested.join('\n'));
    assert.ok(requested.includes(`${SITE}/two?a=1&b=2`), requested.join('\n'));
  });

  it('decodes character references, and keeps one beyond Unicode as text', async () => {
    const body =
      '\n' +
      urlset([
        'not a url',
        `${SITE}/&#x41;&#66;&lt;&gt;&quot;&apos;`,
        `${SITE}/max&#x10FFFF;`,
        `${SITE}/over&#x110000;`,
      ]);
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': { headers: XML, chunks: [body] },
    });
    for (const url of [`${SITE}/AB<>"'`, `${SITE}/max\u{10FFFF}`, `${SITE}/over&#x110000;`]) {
      const expected = new URL(url).href.replace(/#.*$/, '');
      assert.ok(
        requested.some((request) => request.replace(/#.*$/, '') === expected),
        `${expected} in ${requested.join('\n')}`,
      );
    }
    assert.match(check.evidence, /3 sampled URLs/);
  });

  it('reads the complete entries of a sitemap that ends inside a <loc>', async () => {
    const body = urlset([`${SITE}/one`]).replace('</urlset>\n', `<url><loc>${SITE}/cut`);
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': { headers: XML, chunks: [body] },
      '/one': PAGE('One'),
    });
    assert.equal(check.status, 'pass', check.evidence);
    assert.ok(!requested.some((url) => url.startsWith(`${SITE}/cut`)));
  });
});

describe('sitemap: control characters in a loc', () => {
  // A C0 or C1 control character, which a terminal can read as an escape sequence.
  const hasControl = (text: string): boolean =>
    Array.from({ length: text.length }, (_, index) => text.charCodeAt(index)).some(
      (code) => code <= 0x1f || (code >= 0x7f && code <= 0x9f),
    );

  const evidenceOf = async (sitemap: string): Promise<string> => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': { headers: XML, chunks: [sitemap] },
      '/one': PAGE('One'),
    });
    return check.evidence;
  };

  it('keeps a character reference to ESC out of the evidence', async () => {
    const evidence = await evidenceOf(urlset([`${SITE}/one`, `${SITE}/red&#x1b;[31m&#x9b;0m`]));
    assert.match(evidence, /\/red/);
    assert.ok(!hasControl(evidence), JSON.stringify(evidence));
  });

  it('keeps a raw ESC in CDATA out of the evidence', async () => {
    const evidence = await evidenceOf(
      urlset([`${SITE}/one`, `<![CDATA[${SITE}/red\u001b[31m\u009b0m]]>`]),
    );
    assert.match(evidence, /\/red/);
    assert.ok(!hasControl(evidence), JSON.stringify(evidence));
  });

  it('keeps a control character in a child sitemap URL out of the evidence', async () => {
    const evidence = await evidenceOf(sitemapIndex([`${SITE}/red&#x1b;[31m.xml`]));
    assert.match(evidence, /\/red/);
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
      '/index.xml': {
        headers: XML,
        chunks: [sitemapIndex([`${SITE}/gone.xml`, `${SITE}/lost.xml`])],
      },
      '/gone.xml': NOT_FOUND,
      '/lost.xml': NOT_FOUND,
    });
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(
      check.evidence,
      /lists no URLs: \S+\/gone\.xml: HTTP 404; \S+\/lost\.xml: HTTP 404$/,
    );
  });

  it('reads child sitemaps until they list enough URLs to sample', async () => {
    const children = ['a', 'b', 'c'].map((name) => `${SITE}/child-${name}.xml`);
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/index.xml`),
      '/index.xml': { headers: XML, chunks: [sitemapIndex(children)] },
      // One URL, then two: the sample is full after the second child.
      '/child-a.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
      '/child-b.xml': { headers: XML, chunks: [urlset([`${SITE}/two`, `${SITE}/three`])] },
      '/child-c.xml': { headers: XML, chunks: [urlset([`${SITE}/four`])] },
      '/one': PAGE('One'),
      '/two': PAGE('Two'),
      '/three': PAGE('Three'),
      '/four': PAGE('Four'),
    });
    assert.equal(check.status, 'pass', check.evidence);
    assert.deepEqual(
      children.map((url) => requested.includes(url)),
      [true, true, false],
    );
  });

  it('reads a bounded count of the sitemaps robots.txt declares', async () => {
    const declared = Array.from({ length: 10 }, (_, index) => `${SITE}/declared-${index}.xml`);
    const { check, requested } = await scan({ '/robots.txt': robots(...declared) });
    const read = declared.filter((url) => requested.includes(url));
    assert.ok(read.length <= 3, `read ${read.length} declared sitemaps`);
    assert.equal(check.status, 'fail', check.evidence);
    assert.match(
      check.evidence,
      /^robots\.txt declares 10 sitemap\(s\), but none could be read: \S+\/declared-0\.xml: HTTP 404; /,
    );
  });

  it('reports a gzip sitemap file as declared but not read', async () => {
    // The HTTP client decodes a gzip Content-Encoding, but not a .gz file.
    const gzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00]);
    const answers = [
      { headers: { 'content-type': 'application/gzip' }, chunks: ['not compressed'] },
      { headers: { 'content-type': 'application/octet-stream' }, chunks: [gzip] },
    ];
    for (const answer of answers) {
      const { check } = await scan({
        '/robots.txt': robots(`${SITE}/sitemap.xml.gz`),
        '/sitemap.xml.gz': answer,
      });
      assert.equal(check.status, 'partial', check.evidence);
      assert.match(check.evidence, /gzip/);
    }
  });

  /** The number of requests that a scan of `routes` sends before it requests `url`. */
  const requestsBefore = async (routes: Routes, url: string): Promise<number> => {
    const { requested } = await scan(routes);
    const count = requested.indexOf(url);
    assert.ok(count > 0, `the scan should request ${url}`);
    return count;
  };

  it('is unmeasured, not failed, when the request budget refused the sitemap', async () => {
    const routes: Routes = {
      '/robots.txt': robots(`${SITE}/sitemap.xml`),
      '/sitemap.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
    };
    // A budget of every request before the sitemap refuses the sitemap itself.
    const maxRequests = await requestsBefore(routes, `${SITE}/sitemap.xml`);
    const { check, requested } = await scan(routes, { maxRequests });
    assert.ok(!requested.includes(`${SITE}/sitemap.xml`), 'the budget should refuse the sitemap');
    assert.equal(check.status, 'na', check.evidence);
    assert.equal(check.unmeasured, true);
  });

  it('is unmeasured, not partial, when the request budget refused the child sitemaps', async () => {
    const routes: Routes = {
      '/robots.txt': robots(`${SITE}/index.xml`),
      '/index.xml': { headers: XML, chunks: [sitemapIndex([`${SITE}/pages.xml`])] },
      '/pages.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
    };
    const maxRequests = await requestsBefore(routes, `${SITE}/pages.xml`);
    const { check, requested } = await scan(routes, { maxRequests });
    assert.ok(requested.includes(`${SITE}/index.xml`), 'the budget should allow the index');
    assert.ok(!requested.includes(`${SITE}/pages.xml`), 'the budget should refuse the child');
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

  it('does not follow a Sitemap: line in a robots.txt that answers 404', async () => {
    const { check, requested } = await scan({
      '/robots.txt': { ...robots(`${SITE}/from-404.xml`), status: 404 },
      '/from-404.xml': { headers: XML, chunks: [urlset([`${SITE}/one`])] },
    });
    assert.ok(!requested.includes(`${SITE}/from-404.xml`));
    assert.equal(check.status, 'fail', check.evidence);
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

/**
 * The protocol defines an index as a list of sitemap files. Large sites put an
 * index in an index (www.spotify.com), so the scan reads one level more.
 */
describe('sitemap: an index inside an index', () => {
  const xml = (body: string): { headers: Record<string, string>; chunks: string[] } => ({
    headers: XML,
    chunks: [body],
  });
  const PAGES = { '/one': PAGE('One'), '/two': PAGE('Two'), '/three': PAGE('Three') };
  const THREE = urlset([`${SITE}/one`, `${SITE}/two`, `${SITE}/three`]);

  it('passes when the files one level lower list the URLs', async () => {
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/index.xml`),
      '/index.xml': xml(sitemapIndex([`${SITE}/albums.xml`, `${SITE}/artists.xml`])),
      '/albums.xml': xml(sitemapIndex([`${SITE}/albums-1.xml`, `${SITE}/albums-2.xml`])),
      '/artists.xml': xml(sitemapIndex([`${SITE}/artists-1.xml`])),
      '/albums-1.xml': xml(THREE),
      '/albums-2.xml': xml(THREE),
      '/artists-1.xml': xml(THREE),
      ...PAGES,
    });
    assert.equal(check.status, 'pass', check.evidence);
    assert.deepEqual(
      requested.filter((url) => /(albums|artists)/.test(url)),
      [`${SITE}/albums.xml`, `${SITE}/albums-1.xml`],
    );
  });

  it('reads at most 3 files below the first index, on both levels together', async () => {
    const names = ['a', 'b', 'c', 'd'];
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/index.xml`),
      '/index.xml': xml(sitemapIndex([`${SITE}/nested.xml`, `${SITE}/flat.xml`])),
      '/nested.xml': xml(sitemapIndex(names.map((name) => `${SITE}/empty-${name}.xml`))),
      '/flat.xml': xml(THREE),
      ...Object.fromEntries(names.map((name) => [`/empty-${name}.xml`, xml(urlset([]))])),
      ...PAGES,
    });
    assert.deepEqual(
      requested.filter((url) => /(nested|flat|empty)/.test(url)),
      [`${SITE}/nested.xml`, `${SITE}/empty-a.xml`, `${SITE}/empty-b.xml`],
    );
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(check.evidence, /index\.xml \(a sitemap index\) lists no URLs$/);
  });

  it('requests each file once when the indexes list themselves and each other', async () => {
    const all = ['index', 'loop', 'twice'].map((name) => `${SITE}/${name}.xml`);
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/index.xml`),
      '/index.xml': xml(sitemapIndex(all)),
      '/loop.xml': xml(sitemapIndex([...all].reverse())),
      '/twice.xml': xml(urlset([])),
    });
    assert.deepEqual(
      requested.filter((url) => url.endsWith('.xml')),
      all,
    );
    assert.equal(check.status, 'partial', check.evidence);
  });

  it('stops at the second level of a chain of indexes and says so', async () => {
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/index.xml`),
      '/index.xml': xml(sitemapIndex([`${SITE}/level-1.xml`])),
      '/level-1.xml': xml(sitemapIndex([`${SITE}/level-2.xml`])),
      '/level-2.xml': xml(sitemapIndex([`${SITE}/level-3.xml`])),
      '/level-3.xml': xml(THREE),
      ...PAGES,
    });
    assert.ok(requested.includes(`${SITE}/level-2.xml`));
    assert.ok(!requested.includes(`${SITE}/level-3.xml`));
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(
      check.evidence,
      /lists no URLs: \S+\/level-2\.xml: a sitemap index 2 levels below the first, which the scanner does not read$/,
    );
  });

  it('does not request a file on another origin that a child index lists', async () => {
    const { check, requested } = await scan({
      '/robots.txt': robots(`${SITE}/index.xml`),
      '/index.xml': xml(sitemapIndex([`${SITE}/nested.xml`])),
      '/nested.xml': xml(sitemapIndex(['https://other.example/x.xml', `${SITE}/pages.xml`])),
      '/pages.xml': xml(THREE),
      ...PAGES,
    });
    assert.ok(!requested.some((url) => url.startsWith('https://other.example')));
    assert.equal(check.status, 'pass', check.evidence);
  });

  it('is unmeasured when the request budget refused the file one level lower', async () => {
    const routes: Routes = {
      '/robots.txt': robots(`${SITE}/index.xml`),
      '/index.xml': xml(sitemapIndex([`${SITE}/nested.xml`])),
      '/nested.xml': xml(sitemapIndex([`${SITE}/pages.xml`])),
      '/pages.xml': xml(THREE),
    };
    const before = (await scan(routes)).requested.indexOf(`${SITE}/pages.xml`);
    const { check, requested } = await scan(routes, { maxRequests: before });
    assert.ok(requested.includes(`${SITE}/nested.xml`));
    assert.ok(!requested.includes(`${SITE}/pages.xml`));
    assert.equal(check.unmeasured, true);
  });
});

/**
 * robots.txt of www.bbc.com declares 39 sitemaps. The first lists URLs of
 * another host only, and the third lists pages of the site.
 */
describe('sitemap: a declared sitemap without a URL of the site', () => {
  const xml = (body: string): { headers: Record<string, string>; chunks: string[] } => ({
    headers: XML,
    chunks: [body],
  });
  const declared = ['old', 'older', 'good', 'more'].map((name) => `${SITE}/${name}.xml`);
  const away = xml(urlset(['https://www.other.example/a', 'https://www.other.example/b']));

  it('grades the first of the 3 that lists a URL of the site', async () => {
    const { check, requested } = await scan({
      '/robots.txt': robots(...declared),
      '/old.xml': away,
      '/older.xml': away,
      '/good.xml': xml(urlset([`${SITE}/one`])),
      '/more.xml': xml(urlset([`${SITE}/two`])),
      '/one': PAGE('One'),
    });
    assert.equal(check.status, 'pass', check.evidence);
    assert.match(check.evidence, /good\.xml, 1 of 1 sampled URLs answer$/);
    assert.ok(!requested.includes(`${SITE}/more.xml`));
  });

  it('takes an index with a child on the site before a later sitemap', async () => {
    const { check } = await scan({
      '/robots.txt': robots(...declared),
      '/old.xml': away,
      '/older.xml': xml(sitemapIndex([`${SITE}/child.xml`])),
      '/child.xml': xml(urlset([`${SITE}/one`])),
      '/good.xml': xml(urlset([`${SITE}/two`])),
      '/one': PAGE('One'),
    });
    assert.match(check.evidence, /older\.xml \(a sitemap index\), 1 of 1 sampled URLs answer$/);
  });

  it('grades the first sitemap when none of the 3 lists a URL of the site', async () => {
    const { check } = await scan({
      '/robots.txt': robots(...declared),
      '/old.xml': away,
      '/older.xml': away,
      '/good.xml': away,
    });
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(check.evidence, /old\.xml lists no URLs on this site$/);
  });

  it('names an unreadable sitemap that comes before the one it grades', async () => {
    const { check } = await scan({
      '/robots.txt': robots(`${SITE}/gone.xml`, `${SITE}/old.xml`, `${SITE}/good.xml`),
      '/old.xml': away,
      '/good.xml': xml(urlset([`${SITE}/one`])),
      '/one': { status: 404, chunks: ['gone'] },
    });
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(check.evidence, /good\.xml: 1 of 1 sampled URLs did not answer/);
  });
});
