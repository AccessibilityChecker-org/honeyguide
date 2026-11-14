/**
 * A recording of a site: what it keeps, what it removes, and that a scan of
 * it gives the result of the scan that made it.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { PROBE_USER_AGENTS, checkReadiness } from '../../src/readiness/index.js';
import { resultOf } from '../../tools/site-list.js';
import type { SiteResult } from '../../tools/site-list.js';
import { decodeBody, recordingFetch, replayFetch, replaySite } from '../../tools/site-recording.js';
import type { RawExchange, Recording } from '../../tools/site-recording.js';
import { sanitiseRecording } from '../../tools/site-sanitise.js';
import { GOOD_ROUTES, RICH_HOME } from '../support/fixtures.js';
import { stubResolver } from '../support/net.js';
import type { Routes } from '../support/readiness.js';
import { routedFetch } from '../support/readiness.js';

const SITE = 'https://store.example';

const exchange = (url: string, body: string, more: Partial<RawExchange> = {}): RawExchange => ({
  method: 'GET',
  url,
  requestHeaders: {},
  status: 200,
  headers: [['content-type', 'text/html']],
  body,
  ...more,
});

/** The body that the recording holds for the one response of `raw`. */
const cleanBody = (raw: RawExchange): string => {
  const recording = sanitiseRecording(SITE, [raw]);
  const key = recording.exchanges[0]?.body;
  return key === undefined ? '' : decodeBody(recording.bodies[key] ?? '');
};

const cleanHeaders = (raw: RawExchange): Readonly<Record<string, string>> => {
  const recording = sanitiseRecording(SITE, [raw]);
  return recording.headers[recording.exchanges[0]?.headers ?? ''] ?? {};
};

/** Scan a route table, and make the recording of that scan. */
const record = async (routes: Routes): Promise<{ live: SiteResult; recording: Recording }> => {
  const recorded: Promise<RawExchange>[] = [];
  const routed = routedFetch(routes).fetch as (url: string, init: RequestInit) => Promise<Response>;
  const live = await resultOf(() =>
    checkReadiness(SITE, { fetch: recordingFetch(routed, recorded), resolveDns: stubResolver({}) }),
  );
  return { live, recording: sanitiseRecording(SITE, await Promise.all(recorded)) };
};

describe('site recording: a scan of the recording', () => {
  it('gives the score and the status of each check of the scan that made it', async () => {
    const { live, recording } = await record(GOOD_ROUTES);
    assert.ok('score' in live);
    assert.deepEqual(await replaySite(recording), live);
  });

  it('gives the result of a site that has almost no documents', async () => {
    const { live, recording } = await record({
      '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
    });
    assert.ok('score' in live);
    assert.deepEqual(await replaySite(recording), live);
  });

  it('keeps the response for each agent user agent and for a Markdown request apart', async () => {
    const [agent, agentHeader] = PROBE_USER_AGENTS[0] ?? ['', ''];
    const recording = sanitiseRecording(SITE, [
      exchange(`${SITE}/`, '<p>For browsers</p>'),
      exchange(`${SITE}/`, '', { status: 403, requestHeaders: { 'user-agent': agentHeader } }),
      exchange(`${SITE}/`, '# For agents', { requestHeaders: { accept: 'text/markdown' } }),
    ]);
    const replay = replayFetch(recording);
    assert.equal((await replay(`${SITE}/`)).status, 200);
    assert.equal(
      (await replay(`${SITE}/`, { headers: { 'user-agent': agentHeader } })).status,
      403,
      agent,
    );
    const markdown = await replay(`${SITE}/`, { headers: { accept: 'text/markdown' } });
    assert.equal(await markdown.text(), '# xxx xxxxxx');
  });

  it('gives the second response to the second request for one URL, and then repeats it', async () => {
    const recording = sanitiseRecording(SITE, [
      exchange(`${SITE}/llms.txt`, '', { status: 429 }),
      exchange(`${SITE}/llms.txt`, '# Guide'),
    ]);
    const replay = replayFetch(recording);
    const statuses = [];
    for (let request = 0; request < 3; request += 1) {
      statuses.push((await replay(`${SITE}/llms.txt`)).status);
    }
    assert.deepEqual(statuses, [429, 200, 200]);
  });

  it('rejects a request that the recording does not have', async () => {
    const replay = replayFetch(sanitiseRecording(SITE, [exchange(`${SITE}/`, '<p>Home</p>')]));
    await assert.rejects(
      () => replay(`${SITE}/new-path`),
      /the recording has no response for GET https:\/\/store\.example\/new-path/,
    );
  });

  it('finds the two requests that have the time in their path', async () => {
    const replay = replayFetch(
      sanitiseRecording(SITE, [
        exchange(`${SITE}/honeyguide-probe-m3x9`, 'Not found', { status: 404 }),
      ]),
    );
    assert.equal((await replay(`${SITE}/honeyguide-probe-zz81`)).status, 404);
  });

  it('gives a cut JSON document its size again, so that the scanner cuts it again', async () => {
    const cut = exchange(`${SITE}/openapi.json`, '{"components":{},"openapi":"3.1.0","paths":{', {
      headers: [['content-type', 'application/json']],
      cutAt: 300_000,
    });
    const replay = replayFetch(sanitiseRecording(SITE, [cut]));
    const body = await (await replay(`${SITE}/openapi.json`)).text();
    assert.equal(body.length, 300_000);
    assert.match(body, /^\{"openapi"/);
  });
});

describe('site recording: what a recorded page keeps', () => {
  const page = `<!doctype html><html lang="en"><head><title>Jane Doe writes</title>
    <meta name="description" content="Articles by Jane Doe about gardens.">
    <meta name="csrf-token" content="4f9a1c0b7e2d4f9a1c0b7e2d4f9a1c0b">
    <link rel="stylesheet" href="/site.css"><style>.byline{color:red}</style>
    <script>window.session = "4f9a1c0b7e2d4f9a1c0b7e2d4f9a1c0b";</script>
    <script type="application/ld+json">{"@type":"Article","dateModified":"2026-05-01",
      "author":{"@type":"Person","name":"Jane Doe","email":"jane@doe.example"}}</script>
    </head><body class="theme-a" data-user="jane"><!-- written by Jane Doe -->
    <main><h1>Jane Doe</h1><p>Call 0612345678 or write to jane@doe.example.</p>
    <img src="/jane.jpg" alt="Portrait of Jane Doe">
    <a href="/staff/jane-doe?token=abc123&amp;next=https://store.example/account">Jane Doe</a>
    <a href="/staff/jane-doe#top">Read more</a> <a href="/privacy-policy">Privacy policy</a>
    <a href="mailto:jane@doe.example">Mail</a></main></body></html>`;
  const clean = cleanBody(exchange(`${SITE}/`, page));

  it('removes names, an email address, a phone number and a token', () => {
    for (const secret of ['Jane', 'Doe', 'jane', 'doe.example', '0612345678', '4f9a1c', 'abc123']) {
      assert.ok(!clean.includes(secret), `the recording has "${secret}"`);
    }
    assert.doesNotMatch(clean, /class=|data-user|csrf|<!--|byline|site\.css/);
  });

  it('keeps the length of each text, so that a check counts the same characters', () => {
    assert.match(clean, /<title>x{15}<\/title>/);
    assert.match(clean, /<h1>x{8}<\/h1>/);
    assert.match(clean, /name="description" content="x{35}"/);
    assert.match(clean, /<p>x{45}<\/p>/);
    assert.match(clean, /alt="x{20}"/);
  });

  it('keeps the words that a check looks for in a link', () => {
    assert.match(clean, />xxxx xxx<\/a>/);
    assert.match(clean, />Read more<\/a>/);
    assert.match(clean, /<a href="https:\/\/store\.example\/privacy-policy">Privacy policy<\/a>/);
  });

  it('keeps a phrase that a check looks for in the text of the page', () => {
    const body = cleanBody(
      exchange(`${SITE}/`, '<p>Jane wrote  the API reference.\n Add to cart</p><p>Our pricing</p>'),
    );
    assert.match(body, /<p>x{14} API reference\. Add to cart<\/p><p>xxx pricing<\/p>/);
  });

  it('gives one path one new name, and keeps a URL in a query', () => {
    const hrefs = [...clean.matchAll(/href="([^"]+)"/g)].map((match) =>
      (match[1] ?? '').replaceAll('&amp;', '&'),
    );
    assert.deepEqual(hrefs.slice(0, 2), [
      'https://store.example/x1/x2?token=x&next=https%3A%2F%2Fstore.example%2Fx3',
      'https://store.example/x1/x2',
    ]);
    assert.equal(hrefs.at(-1), 'mailto:x');
  });

  it('keeps the types and the dates of structured data, and removes its names', () => {
    assert.match(clean, /"@type":"Article","dateModified":"2026-05-01"/);
    assert.match(clean, /"@type":"Person","name":"x{8}","email":"x{16}"/);
  });

  it('keeps a path that the scanner requests by its own rule', () => {
    const recording = sanitiseRecording(
      SITE,
      [
        '/robots.txt',
        '/.well-known/agent-card.json',
        '/about-us',
        '/en-US/contact',
        '/sitemap-pages.xml',
      ].map((path) => exchange(`${SITE}${path}`, '')),
    );
    assert.deepEqual(
      recording.exchanges.map((entry) => entry.request),
      [
        'GET https://store.example/robots.txt',
        'GET https://store.example/.well-known/agent-card.json',
        'GET https://store.example/about-us',
        'GET https://store.example/en-US/contact',
        'GET https://store.example/sitemap-pages.xml',
      ],
    );
  });

  it('keeps the word "api" and the word "pricing" in a path with a new name', () => {
    const body = cleanBody(
      exchange(
        `${SITE}/`,
        '<a href="/guides/rest-api-for-jane">A</a><a href="/jane-pricing-2026.html">B</a>',
      ),
    );
    assert.match(body, /href="https:\/\/store\.example\/x1\/x2-api"/);
    assert.match(body, /href="https:\/\/store\.example\/x3-pricing\.html"/);
  });

  it('keeps the mark of a challenge page', () => {
    const challenge = '<html><head><title>Just a moment...</title></head><body></body></html>';
    assert.match(
      cleanBody(exchange(`${SITE}/`, challenge, { status: 403 })),
      /Just a moment\.\.\./,
    );
  });
});

describe('site recording: what the other recorded documents keep', () => {
  it('keeps the directives of robots.txt, and removes the comments', () => {
    const robots = [
      '# Questions: jane@doe.example',
      'User-agent: GPTBot',
      'Disallow: /  # ask Jane',
      'Sitemap: https://store.example/maps/jane.xml',
      'Content-Signal: search=yes',
    ].join('\n');
    assert.equal(
      cleanBody(exchange(`${SITE}/robots.txt`, robots, { headers: [] })),
      'User-agent: GPTBot\nDisallow: /\nSitemap: https://store.example/x1/x2.xml\nContent-Signal: search=yes',
    );
  });

  it('keeps the first URLs of a sitemap, with the new names of their paths', () => {
    const sitemap = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://store.example/news/jane-doe-wins?a=1&amp;b=2</loc><lastmod>2026-01-01</lastmod></url>
      <url><loc>https://store.example/about</loc></url></urlset>`;
    assert.equal(
      cleanBody(exchange(`${SITE}/sitemap.xml`, sitemap)),
      '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
        '<url><loc>https://store.example/x1/x2?a=x&amp;b=x</loc></url>' +
        '<url><loc>https://store.example/about</loc></url></urlset>',
    );
  });

  it('keeps a sitemap index an index', () => {
    const index =
      '<sitemapindex><sitemap><loc>https://store.example/sitemap-1.xml</loc></sitemap></sitemapindex>';
    assert.match(
      cleanBody(exchange(`${SITE}/sitemap.xml`, index)),
      /<sitemapindex [^>]+><sitemap><loc>https:\/\/store\.example\/sitemap-1\.xml<\/loc><\/sitemap><\/sitemapindex>/,
    );
  });

  it('keeps the structure of an OpenAPI document, and masks its free text', () => {
    const openapi = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Orders', version: '2.0.0', contact: { email: 'jane@doe.example' } },
      paths: {
        '/orders': {
          get: { operationId: 'listOrders', description: 'Lists the orders of Jane.' },
        },
      },
    });
    assert.deepEqual(JSON.parse(cleanBody(exchange(`${SITE}/openapi.json`, openapi))), {
      openapi: '3.1.0',
      info: { title: 'xxxxxx', version: '2.0.0', contact: { email: 'xxxxxxxxxxxxxxxx' } },
      paths: {
        '/orders': {
          get: { operationId: 'listOrders', description: 'x'.repeat(25) },
        },
      },
    });
  });

  it('keeps the links and the headings of llms.txt, and masks the other words', () => {
    const llms =
      '# Jane Doe Books\n\n- [Orders API](https://store.example/docs/api/orders): for Jane';
    assert.equal(
      cleanBody(exchange(`${SITE}/llms.txt`, llms, { headers: [] })),
      '# xxxx xxx xxxxx\n\n- [xxxxxx API](https://store.example/docs/api/x1): xxx xxxx',
    );
  });

  it('keeps a response header that a check reads, and no other header', () => {
    const headers = cleanHeaders(
      exchange(`${SITE}/`, '', {
        status: 403,
        headers: [
          ['Content-Type', 'text/html; charset=iso-8859-1'],
          ['Set-Cookie', 'session=4f9a1c0b7e2d; Path=/'],
          ['Set-Cookie', 'datadome=9c1b7e2d4f9a; Path=/'],
          [
            'Content-Security-Policy',
            "script-src 'self' 'nonce-R4nd0mValue' https://cdn.jane.example; img-src *; report-uri https://reports.example/r?id=4f9a1c0b",
          ],
          ['X-Request-Id', '4f9a1c0b7e2d'],
          ['Location', '/login/jane?return=https://store.example/'],
          ['Link', '</v2/jane-spec.json>; rel="service-desc", </jane.css>; rel="preload"'],
        ],
      }),
    );
    assert.deepEqual(headers, {
      'content-type': 'text/html; charset=utf-8',
      'set-cookie': 'datadome=x',
      'content-security-policy':
        "script-src 'self' 'nonce-x' x.example; img-src *; report-uri x.example",
      location: 'https://store.example/x1/x2?return=https%3A%2F%2Fstore.example%2F',
      link: '<https://store.example/x3/x4.json>; rel="service-desc"',
    });
  });
});
