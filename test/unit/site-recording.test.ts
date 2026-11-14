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

describe('site recording: the parts of a page', () => {
  const body = (html: string, more: Partial<RawExchange> = {}): string =>
    cleanBody(exchange(`${SITE}/`, html, more));

  it.each([
    [
      'a JSON-LD block that does not parse',
      '<script type="application/ld+json">{"@type": </script>',
      '<script type="application/ld+json">{</script>',
    ],
    [
      'an empty JSON-LD block',
      '<script type="application/ld+json"> </script>',
      '<script type="application/ld+json"></script>',
    ],
    [
      'an MCP declaration',
      '<script type="application/mcp+json">{"tools":[]}</script>',
      '<script type="application/mcp+json">{"tools":[]}</script>',
    ],
    [
      'a WebMCP registration',
      '<script>navigator.modelContext.registerTool({name:"buy"})</script>',
      '<script>navigator.modelContext.registerTool({name:"buy"})</script>',
    ],
    [
      'the MCP block of a storefront',
      '<script>window.Shopify.MCP.enabled = true;</script>',
      '<script>window.Shopify.MCP.enabled = true;</script>',
    ],
    [
      'a script that redirects',
      '<script>window.location.href = "/jane"</script>',
      '<script>location.replace("x")</script>',
    ],
    [
      'a script that redirects with replace',
      '<script>location.replace ("/jane")</script>',
      '<script>location.replace("x")</script>',
    ],
    ['another inline script', '<script>track("jane")</script>', '<script>;</script>'],
    ['an empty inline script', '<script> </script>', '<script></script>'],
    [
      'an external script',
      '<script src="/jane.js" type="module">ignored()</script>',
      '<script type="module" src="x.js"></script>',
    ],
    [
      'the Swagger UI script',
      '<script src="./swagger-ui-bundle.js"></script>',
      '<script src="./swagger-ui-bundle.js"></script>',
    ],
    [
      'the script of a challenge page',
      '<script src="https://ct.captcha-delivery.com/c.js"></script>',
      '<script src="https://ct.captcha-delivery.com/c.js"></script>',
    ],
  ])('keeps of %s only what a check reads', (_what, html, expected) => {
    assert.ok(body(html).includes(expected), body(html));
  });

  it.each([
    ['<meta charset="utf-8">', '<meta charset="utf-8">'],
    [
      '<meta http-equiv="refresh" content="5; url=/jane">',
      '<meta http-equiv="refresh" content="0">',
    ],
    [
      '<meta name="robots" content="noindex, nofollow">',
      '<meta name="robots" content="noindex, nofollow">',
    ],
    ['<meta name="ROBOTS" content="none">', '<meta name="ROBOTS" content="none">'],
    [
      '<meta property="og:image" content="https://cdn.example/jane.png">',
      `<meta property="og:image" content="${'x'.repeat(28)}">`,
    ],
    ['<meta property="og:type" content="article">', '<meta property="og:type" content="xxxxxxx">'],
    [
      '<meta property="article:modified_time" content="2026-05-01T10:00:00Z">',
      '<meta property="article:modified_time" content="2026-05-01T10:00:00Z">',
    ],
    [
      '<meta property="og:updated_time" content="2026-05-01">',
      '<meta property="og:updated_time" content="2026-05-01">',
    ],
    [
      '<link rel="alternate canonical" href="/jane-doe">',
      '<link rel="alternate canonical" href="https://store.example/x1">',
    ],
  ])('keeps the head element %s', (html, expected) => {
    assert.ok(body(`<head>${html}</head>`).includes(expected), body(`<head>${html}</head>`));
  });

  it.each([
    '<meta name="author" content="Jane Doe">',
    '<meta name="viewport" content="width=device-width">',
    '<meta property="og:title" content="Jane Doe">',
    '<meta http-equiv="content-language" content="en">',
    '<link rel="stylesheet" href="/jane.css">',
    '<link rel="preload" href="/jane.woff2">',
    '<base href="https://jane.example/">',
  ])('removes the head element %s', (html) => {
    assert.equal(body(`<head>${html}</head>`), '<html><head></head><body></body></html>');
  });

  it.each([
    ['<div id="root"></div>', '<div id="root"></div>'],
    ['<div id="__next"></div>', '<div id="__next"></div>'],
    ['<div id="swagger-ui"></div>', '<div id="swagger-ui"></div>'],
    ['<div id="jane-profile"></div>', '<div></div>'],
    ['<p style="color:red; display : none">a</p>', '<p style="display:none">x</p>'],
    ['<p style="visibility:hidden">a</p>', '<p style="display:none">x</p>'],
    ['<p style="color:red">a</p>', '<p>x</p>'],
    ['<p hidden>a</p>', '<p hidden="">x</p>'],
    [
      '<div role="navigation" lang="nl" title="Jane">a</div>',
      '<div role="navigation" lang="nl">x</div>',
    ],
    [
      '<time datetime="2026-05-01" data-author="jane">1 May</time>',
      '<time datetime="2026-05-01">xxxxx</time>',
    ],
    [
      '<form toolname="search" tooldescription="Search the shop" action="/jane"></form>',
      '<form toolname="search" tooldescription="Search the shop"></form>',
    ],
    ['<input name="jane" type="email" value="jane@doe.example">', '<input type="email">'],
    ['<a name="jane-doe" rel="nofollow">a</a>', '<a rel="nofollow">x</a>'],
    ['<img src="/jane.jpg">', '<img>'],
    ['<img alt="" src="/line.png">', '<img alt="">'],
    ['<svg><path d="M0 0"/><title>Jane</title></svg>', '<svg></svg>'],
    ['<style>.jane{}</style>', '<style></style>'],
    ['<iframe src="/jane"></iframe>', '<iframe></iframe>'],
    ['<template><a href="/jane">Jane</a></template>', '<template></template>'],
    [
      '<noscript><img src="/jane.gif" alt="Jane"></noscript>',
      '<noscript><img alt="xxxx"></noscript>',
    ],
  ])('reduces %s to %s', (html, expected) => {
    const clean = body(`<main>${html}</main>`);
    assert.ok(clean.includes(`<main>${expected}</main>`), clean);
  });

  it.each([
    ['<p>Jane   Doe\n writes </p>', '<p>xxxxxxxxxxxxxxx</p>'],
    ['<p> </p>', '<p></p>'],
    ['<p>Café ☕ 😀</p>', '<p>xxxxxxxxx</p>'],
    ['<p>Our GraphQL endpoint</p>', '<p>xxx GraphQL xxxxxxxx</p>'],
    ['<p>Buy now, or shop now!</p>', '<p>Buy now,xxx shop now!</p>'],
    ['<p>Developer docs and REST API</p>', '<p>Developer docs xxx REST API</p>'],
    ['<p>Add to bag</p>', '<p>Add to bag</p>'],
    ['<p>Seepricinghere</p>', '<p>xxxpricingxxxx</p>'],
    ['<a>Contact us</a>', '<a>Contact us</a>'],
    ['<a><b>Learn</b> <i>more</i></a>', '<a><b>Learn</b> <i>more</i></a>'],
    ['<a>About Jane Doe</a>', '<a>About xxxx xxx</a>'],
    ['<a>jane.doe+shop@acme-mail.example</a>', '<a>xxxx.xxx+xxxx@xxxx-xxxx.xxxxxxx</a>'],
    ['<a>See our McpServer and Sitemaps99</a>', '<a>See xxx Mcpxxxxxx xxx Sitemapx00</a>'],
    ['<a>Zoë</a>', '<a>xxx</a>'],
  ])('masks the text of %s', (html, expected) => {
    assert.ok(body(html).includes(`<body>${expected}</body>`), body(html));
  });

  it.each([
    ['https://jane:secret@store.example/a#top', 'https://store.example/x1'],
    ['//cdn.example/jane.png', 'https://cdn.example/x1.png'],
    ['?page=2&q=', 'https://store.example/?page=x&amp;q='],
    [
      '/out?to=https%3A%2F%2Fstore.example%2Fjane&ftp=ftp://jane.example/x',
      'https://store.example/x1?to=https%3A%2F%2Fstore.example%2Fx2&amp;ftp=x',
    ],
    ['#section-jane', '#x'],
    ['mailto:jane@doe.example', 'mailto:x'],
    ['tel:+31612345678', 'tel:x'],
    ['javascript:void(0)', 'javascript:x'],
    ['http://[bad', 'x'],
    ['/en-US/about-us', 'https://store.example/en-US/about-us'],
    ['/nl/privacy_statement', 'https://store.example/nl/privacy_statement'],
    ['/.well-known/mcp.json', 'https://store.example/.well-known/mcp.json'],
    ['/api/graphql', 'https://store.example/api/graphql'],
    ['/specs/openapi.yaml', 'https://store.example/x1/openapi.yaml'],
    ['/jane/sitemap-news.xml.gz', 'https://store.example/x1/sitemap-news.xml.gz'],
    ['/Jane/jane', 'https://store.example/x1/x2'],
    ['/jane-mcp-server/llms-and-swagger', 'https://store.example/x1-mcp/x2-llms-swagger'],
    ['/JANE-API-GUIDE.PDF', 'https://store.example/x1-api.PDF'],
    ['/apiary', 'https://store.example/x1'],
    ['/a//b/', 'https://store.example/x1//x2/'],
  ])('maps the link target %s to %s', (href, expected) => {
    assert.ok(
      body(`<a href="${href}">a</a>`).includes(`<a href="${expected}">`),
      body(`<a href="${href}">a</a>`),
    );
  });

  it('gives one path segment the same new name in each response of a recording', () => {
    const recording = sanitiseRecording(SITE, [
      exchange(`${SITE}/`, '<a href="/team/jane">a</a><a href="/jane/team">b</a>'),
      exchange(`${SITE}/team/jane`, '<a href="/team">c</a>'),
    ]);
    const bodies = recording.exchanges.map((entry) =>
      decodeBody(recording.bodies[entry.body ?? ''] ?? ''),
    );
    assert.match(
      bodies[0] ?? '',
      /href="https:\/\/store\.example\/x1\/x2">x<.*href="https:\/\/store\.example\/x2\/x1">x</,
    );
    assert.match(bodies[1] ?? '', /href="https:\/\/store\.example\/x1">x</);
    assert.equal(recording.exchanges[1]?.request, 'GET https://store.example/x1/x2');
  });

  it('keeps the mark of a challenge page that is in an attribute', () => {
    const challenge = '<html><body><div class="cf-browser-verification">Wait</div></body></html>';
    assert.equal(
      body(challenge),
      '<!-- cf-browser-verification --><html><head></head><body><div>xxxx</div></body></html>',
    );
    assert.match(
      body('<html><body><div id="cf-error-details"></div></body></html>'),
      /^<!-- cf-error-details -->/,
    );
    assert.match(
      body('<title>Access denied | shop.example used Cloudflare to restrict access</title>'),
      /^<!-- Access denied \| x used Cloudflare -->/,
    );
    assert.doesNotMatch(body('<p>Hello</p>'), /<!--/);
  });
});

describe('site recording: the other documents and the headers', () => {
  it.each([
    ['a body of gzip data', '\u001f\u008b\u0008binary', {}, '\u001f'],
    [
      'a YAML OpenAPI document',
      'openapi: 3.0.3\ninfo:\n  contact: jane@doe.example\n',
      {},
      'openapi: 3.0.3\ninfo:\n  contact: x@example.invalid\n',
    ],
    [
      'JSON that does not parse',
      '{"openapi": "3.1.0", "info": jane',
      {},
      '{"openapi": "0.0.0", "xxxx": xxxx',
    ],
    [
      'a cut JSON document with no version key',
      '{"items":[{"name":"Jane',
      { cutAt: 70_000 },
      '{"cut":"',
    ],
    [
      'a text file',
      'Call Jane on 0612345678.\nSee https://store.example/staff/jane, or http://[bad.',
      {},
      'xxxx xxxx xx 0000000000.\nSee https://store.example/x2/x3, xx x.',
    ],
    [
      'a robots.txt file with other lines',
      'Host: jane.example\nCrawl-delay: 5\n  Sitemap:   /maps/jane.xml  \nAllow: /jane # ok',
      {},
      'Crawl-delay: 5\n  Sitemap:   https://store.example/x1/x2.xml\nAllow: /jane',
    ],
  ])('keeps of %s only what a check reads', (_what, raw, more, expected) => {
    const path = raw.includes('Crawl-delay') ? '/robots.txt' : '/document';
    assert.equal(cleanBody(exchange(`${SITE}${path}`, raw, { headers: [], ...more })), expected);
  });

  it('keeps the first 2,000 characters of llms-full.txt', () => {
    const full = cleanBody(
      exchange(`${SITE}/llms-full.txt`, `# Guide\n${'word '.repeat(1000)}`, { headers: [] }),
    );
    assert.equal(full.length, 2000);
    assert.match(full, /^# xxxxx\nxxxx xxxx /);
    assert.equal(
      cleanBody(exchange(`${SITE}/llms.txt`, 'word '.repeat(1000), { headers: [] })).length,
      5000,
    );
  });

  it('keeps the structure of a JSON document, and masks its names and its tokens', () => {
    const card = JSON.stringify({
      name: 'Jane Agent',
      url: 'https://store.example/agents/jane',
      version: '1.2.0',
      key: '4f9a1c0b7e2d4f9a1c0b7e2d4f9a1c0b7e2d',
      skills: [{ id: 'order', description: 'Orders for Jane', tags: ['shop', 'jane@doe.example'] }],
      count: 3,
      live: true,
      owner: null,
    });
    assert.deepEqual(JSON.parse(cleanBody(exchange(`${SITE}/.well-known/agent-card.json`, card))), {
      name: 'xxxxxxxxxx',
      url: 'https://store.example/x1/x2',
      version: '1.2.0',
      key: 'x'.repeat(36),
      skills: [{ id: 'order', description: 'x'.repeat(15), tags: ['shop', 'x@example.invalid'] }],
      count: 3,
      live: true,
      owner: null,
    });
  });

  it('keeps each string of an OpenAPI document that has a meaning', () => {
    const openapi = JSON.stringify({
      swagger: '2.0',
      'x-owner': { team: 'Jane' },
      paths: {
        '/a': {
          get: {
            summary: 'Get Jane',
            parameters: [{ name: 'id', in: 'query' }],
            examples: { one: { value: 'Jane' } },
          },
        },
      },
      definitions: {
        Order: {
          title: 'Jane order',
          properties: { ref: { $ref: '#/definitions/Order', example: 'J1' } },
        },
      },
    });
    assert.deepEqual(JSON.parse(cleanBody(exchange(`${SITE}/swagger.json`, openapi))), {
      swagger: '2.0',
      'x-owner': { team: 'xxxx' },
      paths: {
        '/a': {
          get: {
            summary: 'xxxxxxxx',
            parameters: [{ name: 'id', in: 'query' }],
            examples: { one: { value: 'xxxx' } },
          },
        },
      },
      definitions: {
        Order: {
          title: 'xxxxxxxxxx',
          properties: { ref: { $ref: '#/definitions/Order', example: 'xx' } },
        },
      },
    });
  });

  it('keeps at most 20 URLs of a sitemap, and reads the prefix of its root element', () => {
    const locs = Array.from(
      { length: 25 },
      (_, index) =>
        `<sm:url><sm:loc> https://store.example/p/${index} </sm:loc><image:loc>https://cdn.example/jane.png</image:loc></sm:url>`,
    );
    const clean = cleanBody(
      exchange(
        `${SITE}/sitemap.xml`,
        `<?xml version="1.0"?>\n<sm:urlset xmlns:sm="s">${locs.join('')}</sm:urlset>`,
      ),
    );
    assert.equal(clean.match(/<loc>/g)?.length, 20);
    assert.match(
      clean,
      /^<\?xml version="1\.0" encoding="UTF-8"\?><urlset [^>]+><url><loc>https:\/\/store\.example\/x1\/x2<\/loc><\/url>/,
    );
    assert.doesNotMatch(clean, /cdn\.example|jane/);
  });

  it('decodes and encodes the XML entities of a sitemap URL', () => {
    const sitemap =
      '<urlset><url><loc>https://store.example/a?x=&lt;1&gt;&amp;y=&quot;2&quot;&amp;z=&apos;3&apos;</loc></url><url><loc>not a url</loc></url></urlset>';
    assert.match(
      cleanBody(exchange(`${SITE}/sitemap.xml`, sitemap)),
      /<loc>https:\/\/store\.example\/x1\?x=x&amp;y=x&amp;z=x<\/loc><\/url><url><loc>https:\/\/store\.example\/x2<\/loc>/,
    );
  });

  it('takes a page that names a sitemap element for a page', () => {
    assert.match(
      cleanBody(
        exchange(
          `${SITE}/sitemap.xml`,
          `<html><body>${'filler '.repeat(400)}<urlset></urlset></body></html>`,
        ),
      ),
      /^<html>/,
    );
  });

  it.each([
    [['Vary', 'Accept, Accept-Encoding'], { vary: 'Accept, Accept-Encoding' }],
    [['Strict-Transport-Security', 'max-age=1'], { 'strict-transport-security': 'max-age=1' }],
    [['X-Content-Type-Options', 'nosniff'], { 'x-content-type-options': 'nosniff' }],
    [['X-Frame-Options', 'DENY'], { 'x-frame-options': 'DENY' }],
    [['Referrer-Policy', 'origin'], { 'referrer-policy': 'origin' }],
    [['X-Robots-Tag', 'noindex'], { 'x-robots-tag': 'noindex' }],
    [
      ['Last-Modified', 'Tue, 12 Aug 2026 09:14:00 GMT'],
      { 'last-modified': 'Tue, 12 Aug 2026 09:14:00 GMT' },
    ],
    [['CF-Mitigated', 'challenge'], { 'cf-mitigated': 'challenge' }],
    [['X-Amzn-Waf-Action', 'captcha'], { 'x-amzn-waf-action': 'captcha' }],
    [['X-DD-B', '4f9a1c0b'], { 'x-dd-b': 'x' }],
    [['X-PX-Blocked', '1'], { 'x-px-blocked': 'x' }],
    [['X-Payment-Info', 'token=4f9a'], { 'x-payment-info': 'x' }],
    [['Server', 'AkamaiGHost 4f9a'], { server: 'AkamaiGHost' }],
    [['Server', 'nginx/1.2 (jane)'], {}],
    [['Set-Cookie', '_pxhd=4f9a1c; Path=/'], { 'set-cookie': '_pxhd=x' }],
    [['Set-Cookie', 'datadomeX=1'], {}],
    [['Link', '</jane.css>; rel="preload"'], {}],
    [['Link', '<https://[bad>; rel="service-desc"'], {}],
    [['Location', 'http://[bad'], { location: 'x' }],
    [['ETag', '"4f9a1c0b7e2d"'], {}],
    [['Constructor', 'jane'], {}],
    [
      [
        'Content-Security-Policy-Report-Only',
        "img-src https://*:* data: 'sha256-AbC123+/='; sandbox allow-forms",
      ],
      {
        'content-security-policy-report-only':
          "img-src https://*:* data: 'sha256-x'; sandbox x.example",
      },
    ],
    [
      [
        'Content-Security-Policy',
        "default-src 'none', script-src https://a.example https://b.example HTTPS:",
      ],
      { 'content-security-policy': "default-src 'none', script-src x.example HTTPS:" },
    ],
  ] as const)('reduces the header %j to %j', (header, expected) => {
    assert.deepEqual(cleanHeaders(exchange(`${SITE}/`, '', { headers: [header] })), expected);
  });

  it('joins two values of one header, and keeps each block cookie on its own line', () => {
    const headers = cleanHeaders(
      exchange(`${SITE}/`, '', {
        headers: [
          ['X-Frame-Options', 'DENY'],
          ['x-frame-options', 'DENY'],
          ['Set-Cookie', 'datadome=1'],
          ['Set-Cookie', '_pxhd=2'],
        ],
      }),
    );
    assert.deepEqual(headers, {
      'x-frame-options': 'DENY, DENY',
      'set-cookie': 'datadome=x\n_pxhd=x',
    });
  });

  it('stores an equal body and an equal set of headers once', () => {
    const recording = sanitiseRecording(SITE, [
      exchange(`${SITE}/a`, 'Not found', { status: 404 }),
      exchange(`${SITE}/b`, 'Not found', { status: 404 }),
      exchange(`${SITE}/c`, 'Other text', {
        status: 404,
        headers: [['content-type', 'text/plain']],
      }),
      exchange(`${SITE}/d`, '', { status: 404 }),
    ]);
    assert.deepEqual(
      recording.exchanges.map(({ headers, body }) => [headers, body]),
      [
        ['h1', 'b1'],
        ['h1', 'b1'],
        ['h2', 'b2'],
        ['h1', undefined],
      ],
    );
    assert.deepEqual(Object.keys(recording.bodies), ['b1', 'b2']);
    assert.deepEqual(recording.headers, {
      h1: { 'content-type': 'text/html' },
      h2: { 'content-type': 'text/plain' },
    });
  });
});

describe('site recording: the copy of a response', () => {
  const capture = async (response: Response, init: RequestInit = {}): Promise<RawExchange> => {
    const recorded: Promise<RawExchange>[] = [];
    const record = recordingFetch(() => Promise.resolve(response), recorded);
    await (await record(`${SITE}/page`, init)).text();
    const [raw] = await Promise.all(recorded);
    assert.ok(raw);
    return raw;
  };

  it('has the method, the request headers, the status, the headers and the body', async () => {
    const response = new Response('{"ok":true}', {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    });
    const raw = await capture(response, {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    assert.deepEqual(raw, {
      method: 'POST',
      url: `${SITE}/page`,
      requestHeaders: { accept: 'application/json' },
      status: 201,
      headers: [['content-type', 'application/json']],
      body: '{"ok":true}',
    });
    assert.equal((await capture(new Response('a'))).method, 'GET');
  });

  it('decodes the body with the charset of the response', async () => {
    const latin1 = new Response(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), {
      headers: { 'content-type': 'text/html; charset=iso-8859-1' },
    });
    assert.equal((await capture(latin1)).body, 'café');
    const unknown = new Response('café', {
      headers: { 'content-type': 'text/html; charset=no-such-charset' },
    });
    assert.equal((await capture(unknown)).body, 'café');
  });

  it('stops at the byte cap, and says where it cut the body', async () => {
    const megabyte = 'x'.repeat(1024 * 1024);
    const raw = await capture(new Response(megabyte.repeat(3)));
    assert.equal(raw.cutAt, 2 * 1024 * 1024 + 1);
    assert.equal(raw.body.length, 2 * 1024 * 1024 + 1);
    assert.equal((await capture(new Response(megabyte))).cutAt, undefined);
  });

  it('has an empty body for a response with no body', async () => {
    assert.equal((await capture(new Response(null, { status: 204 }))).body, '');
  });
});

describe('site recording: a response from the recording', () => {
  it('has no body for a status that permits none, and each cookie as its own header', async () => {
    const recording = sanitiseRecording(SITE, [
      exchange(`${SITE}/about`, '', { status: 204 }),
      exchange(`${SITE}/contact`, 'Denied', {
        status: 403,
        headers: [
          ['set-cookie', 'datadome=1'],
          ['set-cookie', '_pxhd=2'],
        ],
      }),
    ]);
    const replay = replayFetch(recording);
    const empty = await replay(`${SITE}/about`);
    assert.equal(empty.status, 204);
    assert.equal(empty.body, null);
    const blocked = await replay(`${SITE}/contact#top`, { method: 'GET' });
    assert.equal(blocked.url, `${SITE}/contact#top`);
    assert.deepEqual(blocked.headers.getSetCookie(), ['datadome=x', '_pxhd=x']);
    assert.equal(await blocked.text(), 'xxxxxx');
  });

  it('keeps a request with another user agent, and a POST request, apart from a GET request', async () => {
    const recording = sanitiseRecording(SITE, [
      exchange(`${SITE}/`, 'home'),
      exchange(`${SITE}/`, 'for a bot', { requestHeaders: { 'user-agent': 'OtherBot/1.0' } }),
      exchange(`${SITE}/`, 'posted', { method: 'POST' }),
    ]);
    assert.deepEqual(
      recording.exchanges.map((entry) => entry.request),
      [
        'GET https://store.example/',
        'GET https://store.example/ as=another user agent',
        'POST https://store.example/',
      ],
    );
    const replay = replayFetch(recording);
    assert.equal(
      await (await replay(`${SITE}/`, { headers: { 'User-Agent': 'OtherBot/1.0' } })).text(),
      'xxx x xxx',
    );
    assert.equal(await (await replay(`${SITE}/`, { method: 'POST' })).text(), 'xxxxxx');
    await assert.rejects(() => replay(`${SITE}/`, { method: 'HEAD' }), /no response for HEAD/);
  });
});
