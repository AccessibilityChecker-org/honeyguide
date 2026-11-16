/**
 * Behavioural tests for the readiness audit, run entirely offline against
 * canned responses.
 */

import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';

import {
  CHECKS,
  CORE_POINTS,
  PROBE_USER_AGENTS,
  checkReadiness,
  scanOrigin,
  scanPage,
} from '../../src/readiness/index.js';
import { isChallengePage } from '../../src/readiness/bot-protection.js';
import { hasApiSurface, parseRobots } from '../../src/readiness/support.js';
import { HtmlDocument } from '../../src/html/document.js';
import { discoverMcpEndpoints } from '../../src/readiness/mcp-probe.js';
import type { HttpResponse } from '../../src/net/http-client.js';
import type { ReadinessCheck, ScanContext } from '../../src/readiness/types.js';
import type { StubResponseSpec } from '../support/net.js';
import { assertLinearCost } from '../support/cost.js';
import { honeyguideError } from '../support/errors.js';
import { stubResolver } from '../support/net.js';
import { APP_SHELL, GOOD_ROUTES, RICH_HOME } from '../support/fixtures.js';
import type { Route, Routes } from '../support/readiness.js';
import {
  checksById,
  requireCheck,
  routedFetch,
  scanRoutes,
  scanWithFetch,
} from '../support/readiness.js';

const PROBE_NAMES = new RegExp(PROBE_USER_AGENTS.map(([name]) => name).join('|'), 'i');

describe('readiness: a well-built store', () => {
  it('passes every applicable check and lands agent-ready', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES);
    const checks = checksById(report);
    const expectedPasses = [
      'http-accessibility',
      'meta-robots-indexable',
      'agent-ua-reachability',
      'ai-crawler-access',
      'sitemap',
      'agent-friendly-404',
      'redirect-hygiene',
      'server-rendered-content',
      'document-metadata',
      'heading-hierarchy',
      'semantic-landmarks',
      'img-alt-coverage',
      'https-transport',
      'security-headers',
      'llms-txt',
      'llms-quality',
      'agents-md',
      'markdown-negotiation',
      'json-ld',
      'high-value-schema',
      'org-schema-completeness',
      'trust-pages',
      'content-freshness',
      'context-budget',
      'interior-pages-render',
      'openapi-spec',
      'openapi-quality',
      'oauth-discovery',
      'scoped-permissions',
      'json-error-responses',
      'pricing-discoverable',
      'mcp-discovery',
      'commerce-protocol',
      'cart-reachable',
    ];
    for (const id of expectedPasses) {
      assert.equal(checks[id]?.status, 'pass', `${id}: ${checks[id]?.evidence ?? 'missing'}`);
    }

    assert.match(checks['interior-pages-render']?.evidence ?? '', /\/boots/);
    assert.match(checks['context-budget']?.evidence ?? '', /measured 3 page\(s\)/);
    // Rounding straight to thousands printed "≈ 0K tokens" for any page under
    // about 2,000 characters, which is most pages.
    assert.doesNotMatch(checks['context-budget']?.evidence ?? '', /≈ 0K tokens/);
    assert.match(checks['scoped-permissions']?.evidence ?? '', /orders:write/);
    assert.match(checks['commerce-protocol']?.evidence ?? '', /2026-04-08/);

    assert.ok(report.score >= 90, `expected >= 90, got ${report.score}`);
    assert.equal(report.tier, 'agent-ready');
    assert.ok(report.buckets.emerging.points >= 3);
    assert.ok(report.buckets.emerging.points <= 5);
    assert.equal(report.coverage.checks, CHECKS.length);
    assert.equal(report.coverage.pagesSampled, 3);
    assert.equal(report.coverage.unmeasured, 0);
    assert.deepEqual(report.warnings, []);
  });

  it('reports audience sub-scores computed from the same checks', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES);
    assert.ok((report.profiles.ai_search_visibility.score ?? 0) >= 70);
    assert.ok((report.profiles.browser_agent_usability.score ?? 0) >= 80);
    assert.ok((report.profiles.api_tool_readiness.score ?? 0) >= 70);
    assert.ok((report.profiles.agentic_commerce.score ?? 0) >= 70);

    const bare = await scanRoutes('https://plain.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [APP_SHELL] },
    });
    assert.equal(bare.profiles.agentic_commerce.score, null);
  });

  it('accepts a bare domain', async () => {
    const report = await scanRoutes('store.example', GOOD_ROUTES);
    assert.equal(report.site, 'https://store.example');
  });
});

describe('readiness: sites that fail the fundamentals', () => {
  it('marks a client-rendered shell down and keeps inapplicable checks out of the score', async () => {
    const report = await scanRoutes('https://plain.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [APP_SHELL] },
      '/#md': { headers: { 'content-type': 'text/html' }, chunks: ['<html></html>'] },
    });
    const checks = checksById(report);

    assert.equal(checks['server-rendered-content']?.status, 'fail');
    assert.match(
      checks['server-rendered-content']?.evidence ?? '',
      /an empty element that a JavaScript app fills/,
    );
    assert.equal(checks['ai-crawler-access']?.status, 'partial');
    assert.equal(checks['document-metadata']?.status, 'fail');
    assert.equal(checks['https-transport']?.status, 'partial');
    assert.equal(checks['llms-txt']?.status, 'fail');

    for (const id of [
      'llms-quality',
      'openapi-spec',
      'openapi-quality',
      'oauth-discovery',
      'scoped-permissions',
      'json-error-responses',
      'pricing-discoverable',
      'commerce-protocol',
      'cart-reachable',
      'interior-pages-render',
    ]) {
      assert.equal(checks[id]?.status, 'na', `${id} should not apply here`);
    }
    assert.ok((report.buckets.extended.notApplicable ?? 0) >= 6);
    assert.ok(report.score < 40, `expected not-ready territory, got ${report.score}`);
    assert.equal(report.tier, 'not-ready');
  });

  it('catches soft 404s and a blanket robots.txt block', async () => {
    const blockEverything = [
      'GPTBot',
      'ClaudeBot',
      'PerplexityBot',
      'CCBot',
      'Bytespider',
      'Amazonbot',
      'Google-Extended',
      'Applebot-Extended',
      'meta-externalagent',
      'anthropic-ai',
      'OAI-SearchBot',
      'ChatGPT-User',
      'Claude-User',
      'Claude-SearchBot',
      'DuckAssistBot',
      'Perplexity-User',
    ]
      .map((bot) => `User-agent: ${bot}\nDisallow: /`)
      .join('\n');

    const softShell = '<html><body><h1>Welcome</h1><p>hello world</p></body></html>';
    const report = await scanWithFetch('https://hostile.example', (async (url: string) => {
      const path = new URL(url).pathname;
      const body = path === '/robots.txt' ? blockEverything : softShell;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
    }) as unknown as typeof fetch);

    const checks = checksById(report);
    assert.equal(checks['agent-friendly-404']?.status, 'fail');
    assert.equal(checks['ai-crawler-access']?.status, 'fail');
    assert.equal(checks['llms-txt']?.status, 'fail', 'HTML masquerading as llms.txt is rejected');
    assert.equal(checks['openapi-spec']?.status, 'na');
    assert.equal(checks['json-error-responses']?.status, 'na');
  });

  it('catches a WAF that blocks AI user agents while robots.txt says welcome', async () => {
    const { fetch: routed } = routedFetch({
      '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
      '/robots.txt': { chunks: ['User-agent: *\nAllow: /\n'] },
    });
    const wafFetch = (blocks: RegExp) =>
      (async (url: string, init: RequestInit) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        const userAgent = headers['user-agent'] ?? '';
        if (blocks.test(userAgent)) {
          return new Response('Forbidden', { status: 403 });
        }
        return routed(url, init);
      }) as unknown as typeof fetch;

    const report = await scanWithFetch('https://waf.example', wafFetch(PROBE_NAMES));
    const checks = checksById(report);
    assert.equal(checks['ai-crawler-access']?.status, 'pass', 'robots.txt says allowed');
    assert.equal(checks['agent-ua-reachability']?.status, 'fail', 'the WAF says otherwise');
    assert.match(checks['agent-ua-reachability']?.evidence ?? '', /Claude-User/);

    const one = await scanWithFetch('https://waf.example', wafFetch(/Claude-User/));
    const reach = checksById(one)['agent-ua-reachability'];
    assert.equal(reach?.status, 'partial', reach?.evidence);
    assert.match(reach?.evidence ?? '', /blocked 1 of the 3 agent user agents: Claude-User \(/);
    assert.doesNotMatch(reach?.evidence ?? '', /ChatGPT-User/);
  });

  it('fails a meta-refresh stub and a noindex homepage', async () => {
    const stub =
      '<html><head><meta http-equiv="refresh" content="0;url=https://elsewhere.example">' +
      '<meta name="robots" content="noindex"></head><body></body></html>';
    const report = await scanRoutes('https://stub.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [stub] },
    });
    const checks = checksById(report);
    assert.equal(checks['redirect-hygiene']?.status, 'fail');
    assert.equal(checks['meta-robots-indexable']?.status, 'fail');
  });

  it('does not call a tiny page with a search form a redirect stub', async () => {
    const searchBox =
      '<html><body><form action="/search"><input name="q"></form>' +
      '<script>if(x)location.href="/l";</script></body></html>';
    const report = await scanRoutes('https://minimal.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [searchBox] },
    });
    assert.equal(checksById(report)['redirect-hygiene']?.status, 'pass');
  });

  it('flags a sloppy OpenAPI spec', async () => {
    const sloppy = JSON.stringify({
      openapi: '3.0.0',
      paths: {
        '/a': { get: { responses: { 200: {} } } },
        '/b': { post: { responses: { 200: {} } } },
      },
    });
    const report = await scanRoutes('https://api.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
      '/openapi.json': { chunks: [sloppy] },
    });
    const checks = checksById(report);
    assert.equal(checks['openapi-spec']?.status, 'pass');
    assert.equal(checks['openapi-quality']?.status, 'fail');
    assert.equal(checks['scoped-permissions']?.status, 'fail');
  });

  it('refuses to report on a homepage it never reached', async () => {
    const deadFetch = (async () => {
      throw new Error('getaddrinfo ENOTFOUND nope.example');
    }) as unknown as typeof fetch;
    await assert.rejects(
      () => scanWithFetch('https://nope.example', deadFetch),
      honeyguideError('TARGET_UNREACHABLE', { origin: 'https://nope.example', kind: 'network' }),
    );
  });
});

describe('readiness: a thin page is not the same as a broken one', () => {
  const THIN_SSR =
    '<!doctype html><html lang="en"><head><title>Tiny</title></head>' +
    '<body><h1>Tiny</h1><p>A short page, served whole, with no scripts at all.</p></body></html>';

  it('does not blame JavaScript for a page that ships none', async () => {
    const report = await scanRoutes('https://tiny.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [THIN_SSR] },
    });
    const check = checksById(report)['server-rendered-content'];
    assert.equal(
      check?.status,
      'partial',
      'no scripts and no app shell is not a rendering failure',
    );
    assert.match(check?.evidence ?? '', /loads no script$/);
    assert.match(check?.problem ?? '', /very little text/);
    assert.doesNotMatch(check?.problem ?? '', /JavaScript/);
  });

  it('still fails a page whose content waits on a script', async () => {
    const shellWithScript =
      '<!doctype html><html lang="en"><head><title>App</title></head>' +
      '<body><div id="root"></div><script src="/app.js"></script></body></html>';
    const report = await scanRoutes('https://app.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [shellWithScript] },
    });
    const check = checksById(report)['server-rendered-content'];
    assert.equal(check?.status, 'fail');
    assert.match(check?.problem ?? '', /JavaScript/);
  });

  it('lets the readable floor reach a thin server-rendered site', async () => {
    const report = await scanRoutes('https://tiny.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [THIN_SSR] },
    });
    assert.equal(report.tier, 'operable');
    assert.match(report.tierNote ?? '', /readable floor/);
  });

  it('headlines a partial as a partial, not as the failure', async () => {
    // No robots.txt evidences "default-allow, but policy is undeclared", so it
    // must not be headlined "robots.txt tells AI crawlers to stay out".
    const report = await scanRoutes('https://tiny.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [THIN_SSR] },
    });
    const check = checksById(report)['ai-crawler-access'];
    assert.equal(check?.status, 'partial');
    assert.match(check?.problem ?? '', /no robots\.txt/);
    assert.doesNotMatch(check?.problem ?? '', /stay out/);
  });
});

describe('readiness: tiers and the readable floor', () => {
  it('lifts a plain-HTML site to operable', async () => {
    const plain = `<html><body><table><tr><td>${'Story title and discussion text here. '.repeat(30)}</td></tr></table><a href="/news">More</a></body></html>`;
    const report = await scanRoutes('https://plain-html.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [plain] },
    });
    assert.ok(report.score < 65, `low score expected, got ${report.score}`);
    assert.equal(report.tier, 'operable');
    assert.match(report.tierNote ?? '', /readable floor/);
  });

  it('gives an app shell no floor, because there is nothing to read', async () => {
    const report = await scanRoutes('https://shell.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [APP_SHELL] },
    });
    assert.notEqual(report.tier, 'operable');
    assert.equal(report.tierNote, undefined);
  });

  it('gives no floor when the user-agent probes were never run', async () => {
    // `agent-ua-reachability` is `na` with `--no-ua-probes`, which is "not
    // measured", not "passed". Accepting it let the flag promote the tier of a
    // site whose WAF blocks every AI crawler, over a note asserting the site
    // "is reachable ... so agents can use it today".
    const plain = `<html><body><table><tr><td>${'Story title and discussion text here. '.repeat(30)}</td></tr></table><a href="/news">More</a></body></html>`;
    const routes = { '/': { headers: { 'content-type': 'text/html' }, chunks: [plain] } };

    const measured = await scanRoutes('https://plain-html.example', routes, { uaProbes: true });
    assert.equal(measured.tier, 'operable', 'a measured, reachable site keeps the floor');

    const unmeasured = await scanRoutes('https://plain-html.example', routes, { uaProbes: false });
    assert.notEqual(unmeasured.tier, 'operable');
    assert.equal(unmeasured.tierNote, undefined);
    assert.ok(
      unmeasured.warnings.some((warning) => warning.includes('user-agent probes were disabled')),
      `expected a warning, got ${JSON.stringify(unmeasured.warnings)}`,
    );
  });
});

describe('readiness: an app shell is not a published document', () => {
  const HOME = `<html lang="en"><head><title>S</title></head><body><main><h1>S</h1>
      <p>${'Copy. '.repeat(40)}</p></main></body></html>`;

  it('is not fooled by a build-stamp comment above the doctype', async () => {
    const shells = [
      '<!doctype html><html><body><div id=root></div></body></html>',
      // Routine build output, and nineteen characters was enough to defeat the
      // prefix match this replaces.
      '<!-- build 7f3a91c --><!doctype html><html><body><div id=root></div></body></html>',
      '\uFEFF<!doctype html><html><body><div id=root></div></body></html>',
      '<!doctype  html><html><body><div id=root></div></body></html>',
      '<!doctype\nhtml><html><body><div id=root></div></body></html>',
      '<html><body><div id=root></div></body></html>',
    ];

    for (const shell of shells) {
      const report = await scanRoutes(
        'https://spa.example',
        {
          '/': { headers: { 'content-type': 'text/html' }, chunks: [HOME] },
          '/AGENTS.md': { headers: { 'content-type': 'text/html' }, chunks: [shell] },
          '/llms.txt': { headers: { 'content-type': 'text/html' }, chunks: [shell] },
        },
        { uaProbes: false },
      );
      const byId = checksById(report);
      assert.equal(byId['agents-md']?.status, 'fail', shell.slice(0, 40));
      assert.equal(byId['llms-txt']?.status, 'fail', shell.slice(0, 40));
    }
  });

  it('still accepts a real document, even one the server mislabels', async () => {
    const markdown = `# Acme\n\n## Pages\n\n- [Menu](/menu): what we bake.\n${'Real content. '.repeat(30)}`;

    for (const type of ['text/markdown', 'text/plain', 'text/html']) {
      const report = await scanRoutes(
        'https://real.example',
        {
          '/': { headers: { 'content-type': 'text/html' }, chunks: [HOME] },
          '/AGENTS.md': { headers: { 'content-type': type }, chunks: [markdown] },
        },
        { uaProbes: false },
      );
      assert.equal(checksById(report)['agents-md']?.status, 'pass', type);
    }
  });
});

describe('readiness: API-surface detection', () => {
  const MARKDOWN = [
    '# Acme Bakery',
    '',
    '> Sourdough since 1998.',
    '',
    '## Pages',
    '',
    '- [Menu](/menu): what we bake each day.',
    '- [Visit](/visit): where to find us.',
    ''.padEnd(200, 'Real llms.txt content. '),
  ].join('\n');

  // Deliberately self-contained: a bakery with a homepage and an llms.txt and
  // nothing else, so the only thing that can trip API detection is the file
  // under test.
  const BAKERY_HOME = `<html lang="en"><head><title>Acme Bakery</title>
    <meta name="description" content="Sourdough since 1998."></head>
    <body><main><h1>Acme Bakery</h1><p>${'We bake bread every morning. '.repeat(30)}</p>
    <a href="/menu">Menu</a><a href="/visit">Visit</a></main></body></html>`;

  async function apiStatuses(site: string, routes: Routes): Promise<string[]> {
    const report = await scanRoutes(site, routes, { uaProbes: false });
    const watched = [
      'openapi-spec',
      'oauth-discovery',
      'scoped-permissions',
      'json-error-responses',
    ];
    return report.checks
      .filter((check) => watched.includes(check.id))
      .map((check) => `${check.id}=${check.status}`);
  }

  const apiChecks = (llmsBody: string, contentType = 'text/plain'): Promise<string[]> =>
    apiStatuses('https://bakery.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [BAKERY_HOME] },
      '/llms.txt': { headers: { 'content-type': contentType }, chunks: [llmsBody] },
    });

  const homeOnly = (html: string): Routes => ({
    '/': { headers: { 'content-type': 'text/html' }, chunks: [html] },
  });

  const docsHome = (body: string): string => `<html lang="en"><head><title>Docs</title>
    <meta name="description" content="Documentation for web developers."></head>
    <body><main><h1>Docs</h1><p>${'Guides for the web platform. '.repeat(30)}</p>
    ${body}</main></body></html>`;

  it('does not give an API to a documentation site that links to its own developer host', async () => {
    // MDN documents web APIs but has none of its own. Its homepage says "API
    // reference" and links to developer.mozilla.org, the host under scan.
    const mdn = docsHome(`<p>Read the Web API reference.</p>
      <a href="/en-US/docs/Web/API">Web APIs</a>
      <a href="/en-US/docs/Web/API/Fetch_API">Fetch API</a>
      <a href="https://developer.mozilla.org/en-US/">MDN</a>`);
    for (const status of await apiStatuses('https://developer.mozilla.org', homeOnly(mdn))) {
      assert.match(status, /=na$/, `${status} on a documentation site without an API`);
    }
  });

  it('gives an API to a site that links to its developer subdomain', async () => {
    // A broken href before it must not stop the scan of the links that follow.
    const home = docsHome(`<a href="http://[broken">Old post</a>
      <a href="https://developer.acme.example/">Developers</a>`);
    for (const status of await apiStatuses('https://acme.example', homeOnly(home))) {
      assert.doesNotMatch(status, /=na$/, `${status} on a site with a developer host`);
    }
  });

  it('gives an API to API prose that a link to an API document supports', async () => {
    const home = docsHome('<p>Our REST API.</p><a href="/swagger.json">Spec</a>');
    for (const status of await apiStatuses('https://acme.example', homeOnly(home))) {
      assert.doesNotMatch(status, /=na$/, `${status} on API prose with an API document link`);
    }
  });

  it('does not count a tag page or a longer path that starts with graphql as an API document', async () => {
    const blog = docsHome(`<p>Five GraphQL tips.</p>
      <a href="/tags/graphql">GraphQL</a><a href="/graphql-meetups">Meetups</a>`);
    for (const status of await apiStatuses('https://blog.example', homeOnly(blog))) {
      assert.match(status, /=na$/, `${status} on a blog with GraphQL pages`);
    }
  });

  it('counts developer. and api. only as the first label of another host', async () => {
    const home = docsHome(`<p>Read the API docs.</p>
      <a href="https://fordevelopers.acme.example/">Jobs</a>
      <a href="https://openapi.acme.example/">Tools</a>`);
    for (const status of await apiStatuses('https://acme.example', homeOnly(home))) {
      assert.match(status, /=na$/, `${status} on hosts that contain developers. or api. later`);
    }
  });

  it('gives an API to API prose next to a link to an api. subdomain of the www. host', async () => {
    const home = docsHome('<p>Read the API docs.</p><a href="https://api.acme.example/">API</a>');
    for (const status of await apiStatuses('https://www.acme.example', homeOnly(home))) {
      assert.doesNotMatch(status, /=na$/, `${status} on API prose with an api. host link`);
    }
  });

  it('does not give an API to a site that links to the developer host of another domain', async () => {
    // astro.build links to developer.chrome.com, the documentation of Chrome.
    const home = docsHome(`<p>Read the API docs.</p>
      <a href="https://developer.chrome.com/">Chrome</a><a href="https://api.chrome.com/">API</a>`);
    for (const status of await apiStatuses('https://astro.build', homeOnly(home))) {
      assert.match(status, /=na$/, `${status} on a link to the developer host of another domain`);
    }
  });

  it('does not take the last two labels as the domain of the scanned site', async () => {
    const home = docsHome('<a href="https://developer.other.co.uk/">Partner</a>');
    for (const status of await apiStatuses('https://example.co.uk', homeOnly(home))) {
      assert.match(status, /=na$/, `${status} on a developer host under the same public suffix`);
    }
  });

  it('does not count the developer host of a sibling subdomain', async () => {
    const home = docsHome('<a href="https://developer.acme.example/">Developers</a>');
    for (const status of await apiStatuses('https://blog.acme.example', homeOnly(home))) {
      assert.match(status, /=na$/, `${status} on a blog that links to a sibling developer host`);
    }
  });

  it('compares a developer host without case or a trailing dot', async () => {
    const dotted = docsHome('<a href="https://DEVELOPER.Acme.Example./">Developers</a>');
    for (const status of await apiStatuses('https://ACME.example', homeOnly(dotted))) {
      assert.doesNotMatch(status, /=na$/, `${status} on a developer host with a trailing dot`);
    }
    const plain = docsHome('<a href="https://developer.acme.example/">Developers</a>');
    for (const status of await apiStatuses('https://acme.example.', homeOnly(plain))) {
      assert.doesNotMatch(status, /=na$/, `${status} on a scanned host with a trailing dot`);
    }
  });

  it('removes www. only as the first label of the scanned host', async () => {
    const home = docsHome('<a href="https://developer.aexample/">Partner</a>');
    for (const status of await apiStatuses('https://awww.example', homeOnly(home))) {
      assert.match(status, /=na$/, `${status} on a scanned host that contains www. later`);
    }
  });

  it('compares a developer host on an IDN domain', async () => {
    const home = docsHome('<a href="https://developer.bäckerei.example/">Entwickler</a>');
    for (const status of await apiStatuses('https://xn--bckerei-5wa.example', homeOnly(home))) {
      assert.doesNotMatch(status, /=na$/, `${status} on a developer host of an IDN domain`);
    }
  });

  it('takes the domain of the scanned site from the host where the homepage landed', async () => {
    const routes = (link: string): Routes => ({
      '/': { status: 301, headers: { location: 'https://www.acme.example/en/' } },
      '/en/': { headers: { 'content-type': 'text/html' }, chunks: [docsHome(link)] },
    });
    for (const status of await apiStatuses(
      'https://old.example',
      routes('<a href="https://developer.acme.example/">Developers</a>'),
    )) {
      assert.doesNotMatch(status, /=na$/, `${status} on a developer host of the final domain`);
    }
    for (const status of await apiStatuses(
      'https://old.example',
      routes('<a href="https://developer.old.example/">Old</a>'),
    )) {
      assert.match(status, /=na$/, `${status} on a developer host of the typed domain`);
    }
  });

  it('resolves a relative link against the page that the homepage redirects to', async () => {
    // `graphql` on /en-US/ is /en-US/graphql, a page, not the endpoint at /graphql.
    const home = docsHome('<p>Learn GraphQL.</p><a href="graphql">GraphQL</a>');
    const routes: Routes = {
      '/': { status: 301, headers: { location: '/en-US/' } },
      '/en-US/': { headers: { 'content-type': 'text/html' }, chunks: [home] },
    };
    for (const status of await apiStatuses('https://docs.example', routes)) {
      assert.match(status, /=na$/, `${status} on a relative link under a redirect`);
    }
  });

  it('does not treat the bare word "api" in prose as an API surface', async () => {
    // `\bapi\b` matched "No public api yet." and turned four protocol checks
    // from `na` into `fail`, which then told a bakery to publish an OpenAPI
    // document.
    const denial = `${MARKDOWN}\n\nNo public api yet.\n`;
    for (const status of await apiChecks(denial)) {
      assert.match(status, /=na$/, `${status} on an llms.txt that denies having an API`);
    }
  });

  it('still detects an API surface that llms.txt actually points at', async () => {
    const reference = `${MARKDOWN}\n\n## API\n\n- [API reference](/docs/api): our REST API.\n`;
    for (const status of await apiChecks(reference)) {
      assert.doesNotMatch(status, /=na$/, `${status} on an llms.txt naming an API reference`);
    }
  });

  it('does not read an API surface out of a single-page app shell', async () => {
    // An SPA answers /llms.txt with its own HTML, and an
    // `href="https://api.example.com"` in that shell is not a claim the site
    // makes about having an API.
    const shell =
      '<!doctype html><html><head><script src="https://api.example.com/app.js"></script></head><body><div id="root"></div></body></html>';
    for (const status of await apiChecks(shell, 'text/html')) {
      assert.match(status, /=na$/, `${status} on an llms.txt serving the SPA shell`);
    }
  });
});

describe('readiness: server-rendered content', () => {
  it('does not count hidden markup as server-rendered text', async () => {
    const copy = 'Real looking product copy that is present in the markup. '.repeat(13);
    const shell = (inner: string): string =>
      `<!doctype html><html lang="en"><head><title>Shop</title>
      <meta name="description" content="A shop."></head><body><div id="root">${inner}</div>
      <script src="/app.js"></script></body></html>`;

    const verdict = async (inner: string): Promise<string> => {
      const report = await scanRoutes('https://spa.example', {
        '/': { headers: { 'content-type': 'text/html' }, chunks: [shell(inner)] },
      });
      const check = report.checks.find((entry) => entry.id === 'server-rendered-content');
      return `${check?.status ?? 'missing'}/${report.tier}/${report.tierNote === undefined ? 'no-floor' : 'floor'}`;
    };

    const empty = await verdict('');
    assert.match(empty, /^fail/);
    assert.equal(await verdict(`<div hidden><h1>Shop</h1><p>${copy}</p></div>`), empty);
    assert.equal(
      await verdict(`<div style="display:none"><h1>Shop</h1><p>${copy}</p></div>`),
      empty,
    );

    // Genuinely visible copy still passes, and still earns the floor.
    const real = await verdict(`<h1>Shop</h1><p>${copy}</p>`);
    assert.match(real, /^pass\/operable\/floor$/);
  });
});

describe('readiness: robots directives', () => {
  it('does not read a crawler-scoped X-Robots-Tag as site-wide', async () => {
    const home = `<html lang="en"><head><title>S</title></head><body><main><h1>S</h1>
      <p>${'Copy. '.repeat(40)}</p></main></body></html>`;
    const status = async (header: string): Promise<string> => {
      const report = await scanRoutes(
        'https://r.example',
        {
          '/': { headers: { 'content-type': 'text/html', 'x-robots-tag': header }, chunks: [home] },
        },
        { uaProbes: false },
      );
      return (
        report.checks.find((check) => check.id === 'meta-robots-indexable')?.status ?? 'missing'
      );
    };

    assert.equal(await status('noindex, nofollow'), 'fail', 'site-wide still fails');

    // A scope is honoured only for the directive it is written against.
    // Carrying it forward is unsound, because duplicate headers arrive joined
    // as "value, value": a CDN's `googlebot: notranslate` then swallowed the
    // application's own site-wide `noindex` and the page was reported
    // indexable. Both spellings of that must fail.
    assert.equal(await status('noindex, googlebot: notranslate'), 'fail');
    assert.equal(await status('googlebot: notranslate, noindex'), 'fail');

    // The cost of stopping at the token: a later directive in a genuinely
    // scoped header reads as site-wide. That is half a check, in the
    // conservative direction, rather than a hidden barrier.
    assert.equal(await status('googlebot: noindex, nofollow'), 'partial');
    assert.equal(await status('googlebot: noindex'), 'pass');

    // Scoped to a search crawler, an assistant agent, or to everyone, it counts.
    assert.equal(await status('claude-user: noindex'), 'fail');
    assert.equal(await status('oai-searchbot: noindex'), 'fail');
    assert.equal(await status('*: noindex'), 'fail');
    // Scoped to a training crawler, it does not count.
    assert.equal(await status('gptbot: noindex'), 'pass');
    // A directive argument is still not a directive.
    assert.equal(await status('max-snippet:-1, max-image-preview:none'), 'pass');
  });
});

describe('readiness: a catch-all page is not the page asked for', () => {
  it('credits no page a catch-all site merely echoed', async () => {
    // A site answering every path with its homepage was credited with
    // "/pricing page with real content" and "/cart renders server-side" in the
    // same report that flagged its soft 404 and refused to credit its about
    // page: three answers to one question.
    const home = `<html lang="en"><head><title>Shop</title>
      <meta name="description" content="A shop."></head><body><main><h1>Shop</h1>
      <p>${'Real product copy on the homepage. '.repeat(30)}</p>
      <a href="/cart">Cart</a><button>Add to cart</button></main></body></html>`;
    const catchAll = (async () =>
      new Response(home, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })) as unknown as typeof fetch;

    const report = await checkReadiness('https://catchall.example', {
      fetch: catchAll,
      resolveDns: stubResolver({}),
      uaProbes: false,
    });
    const byId = checksById(report);

    assert.equal(byId['agent-friendly-404']?.status, 'fail', 'the soft 404 is detected');
    for (const id of [
      'pricing-discoverable',
      'cart-reachable',
      'trust-pages',
      'commerce-protocol',
    ]) {
      assert.equal(byId[id]?.status, 'fail', `${id}: ${byId[id]?.evidence ?? 'missing'}`);
    }
    assert.match(
      byId['cart-reachable']?.evidence ?? '',
      /the page that the site gives for each path/,
    );
  });
});

describe('readiness: a copy of the homepage on a scan of another page', () => {
  const html = { 'content-type': 'text/html' };
  const page = (title: string, text: string): Route => ({
    headers: html,
    chunks: [
      `<html lang="en"><head><title>${title}</title></head><body><main><h1>${title}</h1>
      <p>${text.repeat(20)}</p><button>Add to cart</button></main></body></html>`,
    ],
  });
  const homepage = page('Boot shop', 'Handmade boots from a small workshop. ');
  const boots = page('Boots', 'Leather boots in six sizes and three colours. ');
  const realPricing = page('Pricing', 'Every pair of boots costs the same, with free repairs. ');
  const realCart = page('Cart', 'Your cart is empty. Add a pair of boots to start an order. ');

  const statuses = async (
    routes: Routes,
    ids: readonly string[],
  ): Promise<{ home: string[]; boots: string[] }> => {
    const { fetch } = routedFetch({ '/': homepage, '/boots': boots, ...routes });
    const options = { fetch, resolveDns: stubResolver({}), uaProbes: false };
    const origin = await scanOrigin('https://boots.example', options);
    const onHome = await scanPage('https://boots.example/', origin, options);
    const onBoots = await scanPage('https://boots.example/boots', origin, options);
    const read = (report: typeof onHome): string[] =>
      ids.map((id) => `${id}: ${requireCheck(report, id).status}`);
    return { home: read(onHome), boots: read(onBoots) };
  };

  it('does not credit a copy of the homepage at /pricing', async () => {
    const { home, boots: onBoots } = await statuses({ '/pricing': homepage }, [
      'pricing-discoverable',
    ]);
    assert.deepEqual(home, ['pricing-discoverable: fail']);
    assert.deepEqual(onBoots, home);
  });

  it('does not credit a copy of the homepage at /cart', async () => {
    const { home, boots: onBoots } = await statuses({ '/cart': homepage }, ['cart-reachable']);
    assert.deepEqual(home, ['cart-reachable: fail']);
    assert.deepEqual(onBoots, home);
  });

  it('still credits a real /pricing and a real /cart page', async () => {
    const ids = ['pricing-discoverable', 'cart-reachable'];
    const { home, boots: onBoots } = await statuses(
      { '/pricing': realPricing, '/cart': realCart },
      ids,
    );
    assert.deepEqual(home, ['pricing-discoverable: pass', 'cart-reachable: pass']);
    assert.deepEqual(onBoots, home);
  });
});

describe('readiness: security headers', () => {
  async function headerCheck(headers: Record<string, string>): Promise<string> {
    const home = `<html lang="en"><head><title>Site</title></head><body><main><h1>Site</h1>
      <p>${'Server-rendered copy. '.repeat(30)}</p></main></body></html>`;
    const report = await scanRoutes(
      'https://headers.example',
      { '/': { headers: { 'content-type': 'text/html', ...headers }, chunks: [home] } },
      { uaProbes: false },
    );
    const check = report.checks.find((entry) => entry.id === 'security-headers');
    return `${check?.status ?? 'missing'}: ${check?.evidence ?? ''}`;
  }

  const NONE =
    'fail: https://headers.example sends none of the 4 security headers with a value that has an effect: ' +
    'Content-Security-Policy, X-Content-Type-Options, a frame policy, Referrer-Policy';

  it('names each header whose value has no effect', async () => {
    assert.equal(await headerCheck({}), NONE);
    assert.equal(
      await headerCheck({
        'content-security-policy-report-only': "default-src 'self'",
        'x-content-type-options': 'sniff',
        'x-frame-options': 'allow-all',
        'referrer-policy': 'sometimes',
      }),
      `${NONE}. Without effect: Content-Security-Policy is report-only, X-Content-Type-Options is "sniff", ` +
        'X-Frame-Options is "allow-all", Referrer-Policy is "sometimes"',
    );
    assert.equal(
      await headerCheck({
        'content-security-policy': 'upgrade-insecure-requests; report-uri /csp',
      }),
      `${NONE}. Without effect: Content-Security-Policy restricts no resource type`,
    );
    assert.equal(
      await headerCheck({ 'x-content-type-options': 'n'.repeat(40) }),
      `${NONE}. Without effect: X-Content-Type-Options is "${'n'.repeat(30)}"`,
    );
  });

  it('gives partial for one or two headers with an effect, and pass for three', async () => {
    const sent = 'https://headers.example sends';
    assert.equal(
      await headerCheck({ 'x-content-type-options': 'nosniff' }),
      `partial: ${sent} 1 of the 4 security headers: X-Content-Type-Options`,
    );
    assert.equal(
      await headerCheck({ 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }),
      `partial: ${sent} 2 of the 4 security headers: X-Content-Type-Options, Referrer-Policy`,
    );
    assert.equal(
      await headerCheck({
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'content-security-policy-report-only': "default-src 'self'",
      }),
      `pass: ${sent} 3 of the 4 security headers: X-Content-Type-Options, a frame policy, Referrer-Policy. ` +
        'Without effect: Content-Security-Policy is report-only',
    );
  });

  it('counts a policy with a directive that needs no source list', async () => {
    assert.match(
      await headerCheck({ 'content-security-policy': 'sandbox' }),
      /^partial: .* 1 of the 4/,
    );
  });

  it('reads two Content-Security-Policy headers as two policies', async () => {
    // Duplicate headers arrive joined as "policy-a, policy-b" -- a CDN adding
    // a policy on top of the application's is the ordinary deployment.
    // Splitting on ";" alone merged the last directive of one with the first of
    // the next and swallowed the rest as a source, losing a real frame rule.
    const one = await headerCheck({
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
    });
    const two = await headerCheck({
      'content-security-policy': "default-src 'self', frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
    });
    assert.match(one, /frame/);
    assert.match(two, /frame/, `two headers lost the frame rule: ${two}`);
  });

  it('does not count a frame-ancestors source list that permits every origin', async () => {
    // `frame-ancestors https:` allows framing by any https origin: `*` in all
    // but spelling, and only the literal `*` was caught.
    for (const value of [
      'frame-ancestors *',
      'frame-ancestors https:',
      'frame-ancestors http: https:',
    ]) {
      const result = await headerCheck({ 'content-security-policy': value });
      assert.doesNotMatch(result, /present:.*frame/, `${value} counted as frame protection`);
    }
    const real = await headerCheck({ 'content-security-policy': "frame-ancestors 'self'" });
    assert.match(real, /frame/);
  });

  it('does not count a CSP that enforces nothing', async () => {
    // The file's own rule is that "a header is only protection when its value
    // is one the browser acts on". CSP was the one header tested by presence:
    // `frame-ancestors *` permits framing by every origin and counted as both
    // a CSP and frame protection.
    assert.match(await headerCheck({}), /^fail/);
    assert.match(await headerCheck({ 'content-security-policy': 'frame-ancestors *' }), /^fail/);
    assert.match(await headerCheck({ 'content-security-policy': 'report-uri /csp' }), /^fail/);

    // A policy that restricts something counts, and so does a real frame rule.
    assert.doesNotMatch(
      await headerCheck({ 'content-security-policy': "default-src 'self'" }),
      /^fail/,
    );
    const framed = await headerCheck({ 'content-security-policy': "frame-ancestors 'self'" });
    assert.doesNotMatch(framed, /^fail/);
    assert.match(framed, /frame/);
  });
});

describe('readiness: sitemap probing', () => {
  it('falls back to GET when the server refuses HEAD', async () => {
    // Frameworks that generate /sitemap.xml from a route handler commonly
    // answer HEAD with 405 while serving GET perfectly well, and a HEAD-only
    // probe reported a working sitemap as unreachable.
    const home = `<html lang="en"><head><title>Site</title></head><body><main><h1>Site</h1>
      <p>${'Server-rendered copy. '.repeat(30)}</p></main></body></html>`;
    const sitemap =
      '<?xml version="1.0"?><urlset><url><loc>https://s.example/</loc></url></urlset>';

    const status = async (headOk: boolean): Promise<string> => {
      const report = await scanRoutes(
        'https://s.example',
        {
          '/': { headers: { 'content-type': 'text/html' }, chunks: [home] },
          '/robots.txt': {
            headers: { 'content-type': 'text/plain' },
            chunks: ['Sitemap: https://s.example/sitemap.xml\n'],
          },
          '/sitemap.xml': (request: { method: string }) =>
            request.method === 'HEAD' && !headOk
              ? { status: 405, headers: {}, chunks: [''] }
              : { headers: { 'content-type': 'application/xml' }, chunks: [sitemap] },
        },
        { uaProbes: false },
      );
      return report.checks.find((check) => check.id === 'sitemap')?.status ?? 'missing';
    };

    assert.equal(await status(true), 'pass', 'control: HEAD allowed');
    assert.equal(await status(false), 'pass', 'HEAD refused, GET serves the sitemap');
  });
});

describe('readiness: regexes over site-controlled documents', () => {
  it('stays linear on an llms.txt made of blank lines', async () => {
    // Three patterns over the same untrusted body were quadratic: `\s` matches
    // a newline, so from every line start the engine ran to the end of the
    // whitespace run and backtracked one character at a time. 64 KiB of blank
    // lines cost seconds of blocked event loop, which no deadline can interrupt.
    const contextOf = (blankLines: number): ScanContext => {
      const headers = { text: (): string => 'text/plain' };
      const llms = {
        ok: true,
        status: 200,
        body: '\n'.repeat(blankLines),
        headers,
      } as unknown as HttpResponse;
      return {
        origin: 'https://x.example',
        finalOrigin: 'https://x.example',
        openapi: null,
        text: '',
        document: { links: (): [] => [], inlineScriptBodies: (): [] => [], elements: (): [] => [] },
        resources: {
          llms,
          mcpJson: llms,
          mcpCard: llms,
          openapi: llms,
          openapiWellKnown: llms,
          openapiYaml: llms,
          swagger: llms,
          apiDocs: llms,
          apiCatalog: llms,
          oauthProtectedResource: llms,
          oauthAuthorizationServer: llms,
        },
        linkedApiDescriptions: [llms],
      } as unknown as ScanContext;
    };

    assert.equal(hasApiSurface(contextOf(131_072)), false);
    await assertLinearCost('blank lines', 131_072, contextOf, (context) => {
      hasApiSurface(context);
      discoverMcpEndpoints(context);
    });
  });

  it('stays linear on an llms.txt made of repeated URL prefixes', async () => {
    const contextOf = (prefixes: number): ScanContext => {
      const headers = { text: (): string => 'text/plain' };
      const llms = {
        ok: true,
        status: 200,
        body: 'http://'.repeat(prefixes),
        headers,
      } as unknown as HttpResponse;
      return {
        origin: 'https://x.example',
        finalOrigin: 'https://x.example',
        document: { links: (): [] => [], inlineScriptBodies: (): [] => [], elements: (): [] => [] },
        resources: { llms, mcpJson: llms, mcpCard: llms },
      } as unknown as ScanContext;
    };

    await assertLinearCost('"http://" prefixes', 32_000, contextOf, discoverMcpEndpoints);
  });

  it('extracts a URL correctly after a character that changes length in lower case', () => {
    // Searching a `toLowerCase()` copy and slicing the original is the same
    // offset desync the tokenizer had: `'İ'.toLowerCase()` is two UTF-16
    // units, so one such character earlier in a site-controlled llms.txt cut
    // the URL short from the front, producing `ttps://…` — which is then
    // dropped as cross-origin, losing the site's real MCP endpoint.
    const headers = { text: (): string => 'text/plain' };
    const bodies = [
      'See https://example.com/mcp/v1 for tools.',
      'İstanbul. See https://example.com/mcp/v1 for tools.',
      `${'İ'.repeat(50)} https://example.com/mcp/v1`,
    ];

    for (const body of bodies) {
      const llms = { ok: true, status: 200, body, headers } as unknown as HttpResponse;
      const context = {
        origin: 'https://example.com',
        finalOrigin: 'https://example.com',
        document: { links: (): [] => [], inlineScriptBodies: (): [] => [], elements: (): [] => [] },
        resources: { llms, mcpJson: llms, mcpCard: llms },
      } as unknown as ScanContext;
      const urls = discoverMcpEndpoints(context)
        .filter((candidate) => candidate.provenance === 'target-supplied')
        .map((candidate) => candidate.url);
      assert.deepEqual(urls, ['https://example.com/mcp/v1'], JSON.stringify(body.slice(0, 30)));
    }
  });

  it('still finds the MCP endpoints an llms.txt names', () => {
    const body = [
      '# Acme',
      '',
      '- [MCP server](https://mcp.acme.example/v1): our tool endpoint.',
      'See also <https://acme.example/api/mcp> and https://acme.example/docs (not MCP).',
    ].join('\n');
    const headers = { text: (): string => 'text/plain' };
    const llms = { ok: true, status: 200, body, headers } as unknown as HttpResponse;
    const context = {
      origin: 'https://acme.example',
      finalOrigin: 'https://acme.example',
      document: { links: (): [] => [], inlineScriptBodies: (): [] => [], elements: (): [] => [] },
      resources: { llms, mcpJson: llms, mcpCard: llms },
    } as unknown as ScanContext;

    const urls = discoverMcpEndpoints(context).map((candidate) => candidate.url);
    assert.ok(urls.includes('https://mcp.acme.example/v1'), JSON.stringify(urls));
    assert.ok(urls.includes('https://acme.example/api/mcp'), JSON.stringify(urls));
    assert.ok(!urls.includes('https://acme.example/docs'), JSON.stringify(urls));
  });
});

describe('readiness: challenge-page detection', () => {
  it('is bounded on a body crafted to make the signature backtrack', async () => {
    // `/Access denied \| .* used Cloudflare/` behind a cheap, repeatable prefix
    // rescanned the rest of the line from every match position: a crafted
    // 1 MiB body took 37 seconds with the event loop blocked, so no deadline
    // or abort signal could fire.
    const hostile = (prefixes: number): string => 'Access denied | '.repeat(prefixes);

    assert.equal(isChallengePage(hostile(131_072)), false);
    // The check reads the first 64 KiB, so the large input stays below that.
    await assertLinearCost('"Access denied | " prefixes', 4_000, hostile, isChallengePage);
    assert.equal(
      isChallengePage(
        '<html><body>Access denied | shop.example used Cloudflare to restrict access</body></html>',
      ),
      true,
      'the real interstitial must still be detected',
    );
  });

  it('searches only the start of a body for a challenge signature', () => {
    const late = `${'<p>real page text</p>'.repeat(4_000)}<script>_cf_chl_opt = {}</script>`;
    assert.equal(isChallengePage(late), false);
    assert.equal(isChallengePage('<script>_cf_chl_opt = {}</script>'), true);
  });
});

describe('readiness: interior page sampling', () => {
  it('fetches the URL the site linked to, query string and all', async () => {
    // Stripping the query turned `/product?sku=A1` into `/product`, a URL a
    // query-addressed CMS never published: the resulting 404 was then reported
    // as the site's failure to render interior pages.
    const body = `<p>${'Real product copy that a server rendered in full. '.repeat(20)}</p>`;
    const home = `<html lang="en"><head><title>Shop</title></head><body><main><h1>Shop</h1>
      <p>${'Index copy. '.repeat(30)}</p>
      <a href="/product?sku=A1">Alpha</a><a href="/product?sku=B2">Beta</a>
    </main></body></html>`;
    const routes = {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [home] },
      '/product': { headers: { 'content-type': 'text/html' }, chunks: [body] },
    };
    const { fetch: routed, requests } = routedFetch(routes);
    const report = await checkReadiness('https://shop.example', {
      fetch: routed,
      resolveDns: stubResolver({}),
      uaProbes: false,
    });

    const product = requests.filter((request) => request.url.includes('/product'));
    assert.ok(product.length > 0, 'no interior page was fetched at all');
    assert.ok(
      product.every((request) => request.url.includes('sku=')),
      `the scanner dropped the query: requested ${JSON.stringify(product.map((request) => request.url))}`,
    );
    assert.equal(report.coverage.pagesSampled, 2);
  });
});

describe('readiness: politeness and opt-ins', () => {
  it('sends no POST unless probing is asked for', async () => {
    let posted = false;
    const watchFetch = (async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') posted = true;
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    await scanWithFetch('https://x.example', watchFetch);
    assert.equal(posted, false, 'no POST by default');

    await scanWithFetch('https://x.example', watchFetch, { probe: true });
    assert.equal(posted, true, 'probe: true issues the MCP POST');
  });

  it('skips the AI-user-agent fetches entirely under uaProbes: false', async () => {
    const seen: string[] = [];
    const watchFetch = (async (_url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const userAgent = headers['user-agent'] ?? '';
      if (PROBE_NAMES.test(userAgent)) seen.push(userAgent);
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const report = await scanWithFetch('https://x.example', watchFetch, { uaProbes: false });
    assert.deepEqual(seen, []);
    const check = checksById(report)['agent-ua-reachability'];
    assert.equal(check?.status, 'na');
    assert.match(check?.evidence ?? '', /--no-ua-probes/);
  });
});

describe('readiness: option validation', () => {
  const validFetch = (async () => new Response('ok')) as unknown as typeof fetch;

  it('rejects an unknown option rather than ignoring it', async () => {
    await assert.rejects(
      () => checkReadiness('example.com', { fetch: validFetch, probes: true } as never),
      honeyguideError('INVALID_ARGUMENT', { unknownKeys: ['probes'] }),
    );
  });

  it('rejects an option of the wrong type', async () => {
    await assert.rejects(
      () => checkReadiness('example.com', { fetch: validFetch, probe: 'yes' } as never),
      honeyguideError('INVALID_ARGUMENT', {
        path: 'checkReadiness(options).probe',
        expected: 'a boolean',
        received: 'a string',
      }),
    );
  });

  it('rejects an out-of-range numeric option', async () => {
    await assert.rejects(
      () => checkReadiness('example.com', { fetch: validFetch, maxConcurrent: 0 }),
      honeyguideError('INVALID_ARGUMENT', {
        path: 'checkReadiness(options).maxConcurrent',
        min: 1,
      }),
    );
  });

  it('rejects a site that is not a string', async () => {
    await assert.rejects(
      () => checkReadiness(42 as never, { fetch: validFetch }),
      honeyguideError('INVALID_ARGUMENT', { path: 'checkReadiness(site)', expected: 'a string' }),
    );
  });

  it('rejects an empty site', async () => {
    await assert.rejects(
      () => checkReadiness('   ', { fetch: validFetch }),
      honeyguideError('INVALID_ARGUMENT', { path: 'checkReadiness(site)', expected: undefined }),
    );
  });
});

describe('readiness: robots.txt parsing', () => {
  it('honours specific-group precedence over the wildcard group', () => {
    const groups = parseRobots('User-agent: *\nDisallow: /\nUser-agent: ClaudeBot\nAllow: /\n');
    assert.equal(groups.isRootDisallowed('ClaudeBot'), false);
    assert.equal(groups.isRootDisallowed('GPTBot'), true);
  });

  it('survives a malformed file without throwing, and disallows nobody', () => {
    const groups = parseRobots('nonsense\n\n:::\nDisallow: /x\nUser-agent:\n');
    assert.equal(groups.isRootDisallowed('GPTBot'), false);
    assert.deepEqual([...groups.sitemaps()], []);
  });

  it('does not let a bare User-agent line stand in for every bot', () => {
    const stray = parseRobots('User-agent:\nDisallow: /\n');
    assert.equal(stray.isRootDisallowed('GPTBot'), false);
    const shadowed = parseRobots('User-agent:\nAllow: /\n\nUser-agent: *\nDisallow: /\n');
    assert.equal(shadowed.isRootDisallowed('GPTBot'), true);
  });

  it('matches the user-agent product token exactly, case-insensitively', () => {
    // RFC 9309 matches the product token, not a substring and not a prefix.
    // `robots-parser` implements that reading; an earlier hand-written matcher
    // used a prefix, which this codebase no longer asserts.
    assert.equal(parseRobots('User-agent: bot\nDisallow: /\n').isRootDisallowed('GPTBot'), false);
    assert.equal(
      parseRobots('User-agent: ai\nDisallow: /\n').isRootDisallowed('anthropic-ai'),
      false,
    );
    assert.equal(parseRobots('User-agent: gptbot\nDisallow: /\n').isRootDisallowed('GPTBot'), true);
    assert.equal(
      parseRobots('User-agent: Claude\nDisallow: /\n').isRootDisallowed('ClaudeBot'),
      false,
    );
  });

  it('applies longest-match precedence, so an empty Allow does not override Disallow: /', () => {
    // An empty `Allow:` matches nothing and must not win over `Disallow: /`.
    assert.equal(
      parseRobots('User-agent: *\nAllow:\nDisallow: /\n').isRootDisallowed('GPTBot'),
      true,
    );
    assert.equal(
      parseRobots('User-agent: *\nDisallow: /\nAllow: /$\n').isRootDisallowed('GPTBot'),
      false,
    );
    assert.equal(parseRobots('User-agent: *\nDisallow: /*\n').isRootDisallowed('GPTBot'), true);
  });

  it('reads Sitemap: lines whatever their case', () => {
    const groups = parseRobots(
      'SITEMAP: https://s.example/a.xml\nsitemap:https://s.example/b.xml\n',
      'https://s.example',
    );
    assert.deepEqual(
      [...groups.sitemaps()],
      ['https://s.example/a.xml', 'https://s.example/b.xml'],
    );
  });
});

describe('readiness: registry integrity', () => {
  it('keeps core weights summing to the core budget', () => {
    const coreSum = CHECKS.filter((check) => check.bucket === 'core').reduce(
      (total, check) => total + check.weight,
      0,
    );
    assert.equal(
      coreSum,
      CORE_POINTS,
      `core weights must sum to ${CORE_POINTS}, got ${coreSum}: rebalance the check you touched`,
    );
  });

  it('has unique ids and complete definitions', () => {
    const ids = CHECKS.map((check) => check.id);
    assert.equal(new Set(ids).size, ids.length, 'duplicate check id');
    for (const check of CHECKS) {
      assert.ok(check.id !== '' && check.name !== '' && check.remediation !== '');
      assert.ok(typeof check.run === 'function');
      assert.ok(['core', 'extended', 'emerging'].includes(check.bucket));
      const hasWeight = check.bucket === 'emerging' ? check.weight === 0 : check.weight > 0;
      assert.ok(Number.isInteger(check.weight) && hasWeight, `bad weight on ${check.id}`);
    }
  });
});

describe('readiness: DNS is a required control', () => {
  it('refuses to scan when address checks cannot run', async () => {
    const validFetch = (async () => new Response('ok')) as unknown as typeof fetch;
    await assert.rejects(
      () =>
        checkReadiness('example.com', {
          fetch: validFetch,
          resolveDns: stubResolver({ 'example.com': [] }),
        }),
      honeyguideError('TARGET_UNREACHABLE', { origin: 'https://example.com', kind: 'dns' }),
    );
  });
});

describe('readiness: trust pages behind a shared navigation menu', () => {
  it('tells pages apart by their own content, not the chrome they share', async () => {
    // A long shared nav made every page look like every other page, so real
    // about, contact and privacy pages were reported as missing.
    const nav = `<nav>${Array.from({ length: 80 }, (_unused, index) => `<a href="/c${index}">Category number ${index} with a long label</a>`).join('')}</nav>`;
    const page = (title: string, copy: string): string =>
      `<html lang="en"><head><title>${title}</title></head><body><header>${nav}</header>` +
      `<main><h1>${title}</h1><p>${copy.repeat(12)}</p></main><footer>${nav}</footer></body></html>`;
    const routes = {
      '/': {
        headers: { 'content-type': 'text/html' },
        chunks: [page('Home', 'Welcome to the shop, browse the catalogue. ')],
      },
      '/about': {
        headers: { 'content-type': 'text/html' },
        chunks: [page('About', 'We have made boots since 1998 in a small workshop. ')],
      },
      '/contact': {
        headers: { 'content-type': 'text/html' },
        chunks: [page('Contact', 'Write to hello at the shop or call the workshop. ')],
      },
      '/privacy': {
        headers: { 'content-type': 'text/html' },
        chunks: [page('Privacy', 'What we store, for how long, and how to ask us to delete it. ')],
      },
    };
    const report = await scanRoutes('https://nav.example', routes, { uaProbes: false });
    const trust = report.checks.find((check) => check.id === 'trust-pages');
    assert.equal(trust?.status, 'pass', trust?.evidence);
  });
});

describe('readiness: robots.txt bot groups', () => {
  const TRAINING_CRAWLERS = [
    'GPTBot',
    'ClaudeBot',
    'anthropic-ai',
    'Google-Extended',
    'CCBot',
    'Bytespider',
    'Applebot-Extended',
    'Amazonbot',
    'meta-externalagent',
  ];
  const blockAll = (bots: readonly string[]): string =>
    bots.map((bot) => `User-agent: ${bot}\nDisallow: /\n`).join('\n');
  const accessWith = async (robots: string) => {
    const report = await scanRoutes(
      'https://groups.example',
      { ...GOOD_ROUTES, '/robots.txt': { chunks: [robots] } },
      { uaProbes: false },
    );
    return checksById(report)['ai-crawler-access'];
  };

  it('gives full points for access when robots.txt blocks only training crawlers', async () => {
    const check = await accessWith(blockAll(TRAINING_CRAWLERS));
    assert.equal(check?.status, 'pass', check?.evidence);
    assert.match(check?.evidence ?? '', /training crawlers.*the score does not count them/);
    assert.match(check?.evidence ?? '', /blocks 9 of 9 training crawlers \(GPTBot, ClaudeBot, /);
  });

  it('scores a block of an assistant agent or a search crawler', async () => {
    for (const bot of ['Claude-User', 'OAI-SearchBot']) {
      const check = await accessWith(blockAll([bot]));
      assert.equal(check?.status, 'partial', check?.evidence);
      assert.match(check?.evidence ?? '', new RegExp(bot));
      assert.equal(
        check?.problem,
        'robots.txt blocks 1 of the 7 search crawlers and assistant agents',
      );
    }
  });

  it('marks the list of blocked bots as cut only when it leaves bots out', async () => {
    const scored = [
      'OAI-SearchBot',
      'Claude-SearchBot',
      'PerplexityBot',
      'ChatGPT-User',
      'Claude-User',
      'Perplexity-User',
    ];
    const listed = await accessWith(blockAll(scored));
    assert.equal(listed?.status, 'fail', listed?.evidence);
    assert.match(listed?.evidence ?? '', /Claude-User, Perplexity-User$/);

    // A site-wide block with a few bots let through fails on the rule, not the
    // count, and lists only the bots that it blocks.
    const allowed = scored
      .slice(0, 5)
      .map((bot) => `User-agent: ${bot}\nAllow: /\n`)
      .join('\n');
    const few = await accessWith(`User-agent: *\nDisallow: /\n\n${allowed}`);
    assert.equal(few?.status, 'fail', few?.evidence);
    assert.match(
      few?.evidence ?? '',
      /blocks 2 of the 7 .*: Perplexity-User, DuckAssistBot\. The file blocks 9 of 9 training/,
    );

    const cut = await accessWith(blockAll([...scored, 'DuckAssistBot']));
    assert.equal(cut?.status, 'fail', cut?.evidence);
    assert.match(cut?.evidence ?? '', /Perplexity-User…$/);
  });

  it('sends the user-agent probe as assistant agents, not as training crawlers', async () => {
    const seen: string[] = [];
    const { fetch: routed } = routedFetch(GOOD_ROUTES);
    const watchFetch = (async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const userAgent = headers['user-agent'] ?? '';
      if (userAgent.includes('compatible;')) seen.push(userAgent);
      return routed(url, init);
    }) as unknown as typeof fetch;

    const report = await scanWithFetch('https://probe.example', watchFetch, { uaProbes: true });
    for (const agent of ['ChatGPT-User', 'Claude-User', 'Perplexity-User']) {
      assert.ok(
        seen.some((userAgent) => userAgent.includes(agent)),
        `${agent} not sent: ${seen.join(' | ')}`,
      );
    }
    assert.ok(!seen.some((userAgent) => /ClaudeBot|GPTBot/.test(userAgent)), seen.join(' | '));

    const check = checksById(report)['agent-ua-reachability'];
    assert.equal(check?.status, 'pass', check?.evidence);
    assert.match(check?.evidence ?? '', /does not come from the IP addresses of/);
  });
});

describe('readiness: robots.txt that cannot be fetched', () => {
  it('treats a 5xx as disallow-all, and a 4xx as default-allow', async () => {
    const status = async (code: number): Promise<string> => {
      const report = await scanRoutes(
        'https://r.example',
        { ...GOOD_ROUTES, '/robots.txt': { status: code, headers: {}, chunks: ['down'] } },
        { uaProbes: false },
      );
      const check = report.checks.find((entry) => entry.id === 'ai-crawler-access');
      return `${check?.status ?? 'missing'}: ${check?.evidence ?? ''}`;
    };
    // RFC 9309 §2.3.1.4: unavailable means fully disallowed until it recovers.
    assert.match(await status(503), /^fail.*disallowed/);
    assert.match(await status(404), /^partial.*no rule disallows a crawler/);
  });
});

describe('readiness: trust pages that are nothing but navigation', () => {
  it('does not credit a page whose only content is the shared chrome inside a wrapper', async () => {
    // Chrome was excluded only as a direct child of <body>; one wrapper div --
    // the commonest layout there is -- defeated it, and 276 characters of
    // navigation cleared the threshold as "real content".
    const nav = `<nav>${Array.from({ length: 18 }, (_unused, index) => `<a href="/c${index}">Category ${index}</a>`).join('')}</nav>`;
    const chromeOnly = `<html lang="en"><head><title>T</title></head><body><div class="wrapper"><header>${nav}</header><footer><p>© Shop</p></footer></div></body></html>`;
    const routes = {
      ...GOOD_ROUTES,
      '/about': { headers: { 'content-type': 'text/html' }, chunks: [chromeOnly] },
      '/contact': { headers: { 'content-type': 'text/html' }, chunks: [chromeOnly] },
      '/privacy': { headers: { 'content-type': 'text/html' }, chunks: [chromeOnly] },
      '/privacy-policy': { headers: { 'content-type': 'text/html' }, chunks: [chromeOnly] },
    };
    const report = await scanRoutes('https://chrome.example', routes, { uaProbes: false });
    const trust = report.checks.find((check) => check.id === 'trust-pages');
    assert.notEqual(trust?.status, 'pass', trust?.evidence);
  });
});

describe('readiness: a site that answers HTTP 429', () => {
  const llms = GOOD_ROUTES['/llms.txt'] as StubResponseSpec;

  it('marks llms.txt unmeasured, with a rate-limit warning, when the retry also gets 429', async () => {
    const report = await scanRoutes(
      'https://busy.example',
      { ...GOOD_ROUTES, '/llms.txt': { status: 429, headers: { 'retry-after': '0' } } },
      { uaProbes: false },
    );
    const checks = checksById(report);
    assert.equal(checks['llms-txt']?.status, 'na', checks['llms-txt']?.evidence);
    assert.equal(checks['llms-txt']?.unmeasured, true);
    assert.match(checks['llms-txt']?.evidence ?? '', /rate limited/);
    assert.ok(
      report.warnings.some((warning) => warning.includes('rate limited')),
      report.warnings.join('\n'),
    );
  });

  it('gives the real llms.txt result after a short Retry-After', async () => {
    let calls = 0;
    const report = await scanRoutes(
      'https://busy.example',
      {
        ...GOOD_ROUTES,
        '/llms.txt': () => {
          calls += 1;
          return calls === 1 ? { status: 429, headers: { 'retry-after': '1' } } : llms;
        },
      },
      { uaProbes: false },
    );
    const checks = checksById(report);
    assert.equal(calls, 2);
    assert.equal(checks['llms-txt']?.status, 'pass', checks['llms-txt']?.evidence);
    assert.equal(checks['llms-txt']?.unmeasured, undefined);
    assert.ok(!report.warnings.some((warning) => warning.includes('rate limited')));
  });

  it('refuses a scan whose homepage stays rate limited', async () => {
    await assert.rejects(
      scanRoutes(
        'https://busy.example',
        { ...GOOD_ROUTES, '/': { status: 429, headers: { 'retry-after': '0' } } },
        { uaProbes: false },
      ),
      (error: Error) =>
        error.name === 'TargetUnreachableError' && error.message.includes('rate limited'),
    );
  });
});

describe('readiness: HTTP 429 across the split API and the probes', () => {
  const busy = { status: 429, headers: { 'retry-after': '0' } } as const;

  /** A fetch that answers HTTP 429 to the AI user agents and serves the routes to all else. */
  function throttleAiAgents(routes: Routes): typeof fetch {
    const { fetch: routed } = routedFetch(routes);
    return (async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      if (PROBE_NAMES.test(headers['user-agent'] ?? '')) {
        return new Response('Too many', { status: 429, headers: { 'retry-after': '0' } });
      }
      return routed(url, init);
    }) as unknown as typeof fetch;
  }

  const isRateLimitWarning = (warning: string): boolean => warning.includes('rate limited');

  it('keeps the rate-limit warning when scanOrigin and scanPage use separate clients', async () => {
    const routes = { ...GOOD_ROUTES, '/llms.txt': busy };
    const options = { resolveDns: stubResolver({}), uaProbes: false };
    const origin = await scanOrigin('https://busy.example', {
      ...options,
      fetch: routedFetch(routes).fetch,
    });
    const report = await scanPage('https://busy.example/', origin, {
      ...options,
      fetch: routedFetch(routes).fetch,
    });
    assert.equal(origin.warnings.filter(isRateLimitWarning).length, 1, origin.warnings.join('\n'));
    assert.equal(report.warnings.filter(isRateLimitWarning).length, 1, report.warnings.join('\n'));
    assert.equal(checksById(report)['llms-txt']?.unmeasured, true);
  });

  it('gives one rate-limit warning when checkReadiness runs both phases on one client', async () => {
    const report = await scanRoutes(
      'https://busy.example',
      { ...GOOD_ROUTES, '/llms.txt': busy },
      { uaProbes: false },
    );
    const warnings = report.warnings.filter(isRateLimitWarning);
    assert.equal(warnings.length, 1, report.warnings.join('\n'));
    assert.match(warnings[0] ?? '', /^1 request/);
  });

  it('grades a 429 that only the AI user agents get as a block', async () => {
    const report = await scanWithFetch(
      'https://waf.example',
      throttleAiAgents({
        '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
        '/robots.txt': { chunks: ['User-agent: *\nAllow: /\n'] },
      }),
    );
    const check = checksById(report)['agent-ua-reachability'];
    assert.equal(check?.status, 'fail', check?.evidence);
    assert.equal(check?.unmeasured, undefined);
    assert.match(check?.evidence ?? '', /Claude-User \(answered HTTP 429\)/);
    assert.ok(!report.warnings.some(isRateLimitWarning), report.warnings.join('\n'));
  });

  it('keeps agent-ua-reachability unmeasured when other requests are rate limited too', async () => {
    const report = await scanWithFetch(
      'https://busy.example',
      throttleAiAgents({ ...GOOD_ROUTES, '/llms.txt': busy }),
    );
    const check = checksById(report)['agent-ua-reachability'];
    assert.equal(check?.status, 'na', check?.evidence);
    assert.equal(check?.unmeasured, true);
  });

  it('marks mcp-discovery unmeasured when the JSON-RPC probe gets 429', async () => {
    const report = await scanRoutes(
      'https://busy.example',
      { ...GOOD_ROUTES, '/.well-known/mcp.json': { status: 404 }, '/api/mcp': busy },
      { uaProbes: false, probe: true },
    );
    const check = checksById(report)['mcp-discovery'];
    assert.equal(check?.status, 'na', check?.evidence);
    assert.equal(check?.unmeasured, true);
    assert.match(check?.evidence ?? '', /rate limited/);
    assert.match(report.mcp?.evidence ?? '', /not measured: .*rate limited/, report.mcp?.evidence);
  });
});

describe('readiness: trust pages that the homepage links to', () => {
  // Shaped on MDN: the root redirects to a locale, the about page lives under
  // that locale, and the footer links to it. The fixed root paths all 404.
  const html = { 'content-type': 'text/html' };
  const page = (title: string, body: string): string =>
    `<html lang="en"><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
  const copy = (text: string): string => `<p>${text.repeat(12)}</p>`;
  const home = (footer: string): string =>
    page('Docs', `${copy('Resources for developers, by developers. ')}<footer>${footer}</footer>`);
  const localeSite = (footer: string): Routes => ({
    '/': { status: 302, headers: { location: '/en-US/' }, chunks: [] },
    '/en-US/': { headers: html, chunks: [home(footer)] },
    '/en-US/about': {
      headers: html,
      chunks: [page('About', copy('We document the open web for everyone who builds it. '))],
    },
    '/en-US/contact': {
      headers: html,
      chunks: [page('Contact', copy('Write to the team through the community forum or by post. '))],
    },
    '/en-US/legal/privacy-notice': {
      headers: html,
      chunks: [page('Privacy notice', copy('What we collect, why, and how long we keep it. '))],
    },
  });
  const trustPage = (title: string): Route => ({
    headers: html,
    chunks: [page(title, copy(`${title} of a small workshop that makes boots. `))],
  });

  const scan = async (
    site: string,
    routes: Routes,
  ): Promise<{ trust: ReadinessCheck; urls: string[] }> => {
    const fetcher = routedFetch(routes);
    const report = await scanWithFetch(site, fetcher.fetch, { uaProbes: false });
    return {
      trust: requireCheck(report, 'trust-pages'),
      urls: fetcher.requests.map((request) => request.url),
    };
  };
  const count = (urls: readonly string[], path: string): number =>
    urls.filter((url) => new URL(url).pathname === path).length;

  it('finds the about and privacy links and the contact page under the locale prefix', async () => {
    const { trust } = await scan(
      'https://docs.example',
      localeSite(
        '<a href="/en-US/about">About</a> <a href="/en-US/legal/privacy-notice">Privacy notice</a>',
      ),
    );
    assert.equal(trust.status, 'pass', trust.evidence);
  });

  it('reports the about page as missing on a site that has none', async () => {
    const routes: Record<string, Route> = {
      ...localeSite('<a href="/en-US/legal/privacy-notice">Privacy notice</a>'),
    };
    delete routes['/en-US/about'];
    const { trust } = await scan('https://docs.example', routes);
    assert.equal(trust.status, 'partial', trust.evidence);
    assert.match(trust.evidence, /It found no page for: about \(\S+ answered HTTP 404\)$/);
  });

  it('follows neither a link to another origin nor a deep article that only says "Privacy"', async () => {
    const routes: Record<string, Route> = {
      ...localeSite(
        '<a href="https://www.other.example/about">About</a> ' +
          '<a href="/en-US/docs/Web/Privacy">Privacy</a>',
      ),
      '/en-US/docs/Web/Privacy': {
        headers: html,
        chunks: [page('Privacy on the web', copy('Browsers limit tracking in several ways. '))],
      },
    };
    delete routes['/en-US/about'];
    delete routes['/en-US/legal/privacy-notice'];
    const { trust, urls } = await scan('https://docs.example', routes);
    assert.ok(!urls.some((url) => url.includes('other.example')), 'left the origin');
    assert.match(
      trust.evidence,
      /It found no page for: about \(\S+ answered HTTP 404\), privacy \(\S+ answered HTTP 404\)$/,
    );
  });

  it('resolves a relative link against the page the homepage landed on', async () => {
    const { trust } = await scan(
      'https://docs.example',
      localeSite('<a href="legal/privacy-notice">Privacy notice</a>'),
    );
    assert.equal(trust.status, 'pass', trust.evidence);
  });

  it('uses the linked page before the fixed root path', async () => {
    const { urls } = await scan('https://plain.example', {
      '/': { headers: html, chunks: [home('<a href="/company/about-us">About us</a>')] },
      '/company/about-us': trustPage('About us'),
      '/about': trustPage('About'),
    });
    assert.equal(count(urls, '/about'), 0, 'the root path was tried although the link answered');
  });

  it('takes a link by its slug alone one level down, or by its text alone', async () => {
    const footers = [
      '<a href="/about_us">Who we are</a> <a href="/contact_us">Get in touch</a> ' +
        '<a href="/privacy-notice">Your data</a>',
      '<a href="/team">About us</a> <a href="/get-in-touch">Contact   us</a> ' +
        '<a href="/legal/data">Privacy statement</a>',
    ];
    for (const footer of footers) {
      const anchors = [...footer.matchAll(/href="([^"]+)">([^<]+)</g)];
      const { trust } = await scan('https://plain.example', {
        '/': { headers: html, chunks: [home(footer)] },
        ...Object.fromEntries(anchors.map(([, path, text]) => [path, trustPage(text ?? '')])),
      });
      assert.equal(trust.status, 'pass', `${footer}: ${trust.evidence}`);
    }
  });

  it('does not take a deeper link on its slug alone, or a link whose name is only part of its text or slug', async () => {
    const links: readonly (readonly [string, string])[] = [
      ['/blog/privacy', 'Why privacy matters'],
      ['/cookies', 'About cookies'],
      ['/blog/what-we-care-about', 'What we care about'],
      ['/blog/stay-in-contact', 'Stay in contact'],
      ['/blog/your-privacy', 'Your privacy'],
      ['/sales', 'Contact sales'],
      ['/cookie-choices', 'Privacy choices'],
      ['/about-cookies', 'Cookies'],
      ['/faq-about', 'FAQ'],
      ['/contact-sales', 'Sales'],
      ['/sales-contact', 'Talk to sales'],
      ['/privacy-settings', 'Settings'],
      ['/cookie-privacy', 'Cookie use'],
    ];
    const footer = links.map(([path, text]) => `<a href="${path}">${text}</a>`).join(' ');
    const { trust } = await scan('https://plain.example', {
      '/': { headers: html, chunks: [home(footer)] },
      ...Object.fromEntries(links.map(([path, text]) => [path, trustPage(text)])),
    });
    assert.equal(trust.status, 'fail', trust.evidence);
  });

  it('treats a first path segment as a locale only when the page language agrees', async () => {
    // "my" is not the language of the page; "enterprise" and "garden" only
    // start or end with the code of that language.
    for (const prefix of ['/my/', '/enterprise/', '/garden/']) {
      const { urls } = await scan('https://plain.example', {
        '/': { status: 302, headers: { location: prefix }, chunks: [] },
        [prefix]: { headers: html, chunks: [home('')] },
      });
      assert.equal(count(urls, `${prefix}about`), 0, prefix);
    }
  });

  it('tries only the root paths on a homepage that has no language and no locale', async () => {
    const { urls } = await scan('https://plain.example', {
      '/': {
        headers: html,
        chunks: [`<html><body><main>${copy('Boots, made by hand. ')}</main></body></html>`],
      },
    });
    const aboutPaths = urls
      .map((url) => new URL(url).pathname)
      .filter((path) => path.includes('about'));
    assert.deepEqual(aboutPaths, ['/about', '/about-us']);
  });

  it('finds the trust pages at the second root path when the homepage links to none', async () => {
    const { trust } = await scan('https://plain.example', {
      '/': { headers: html, chunks: [home('')] },
      '/about-us': trustPage('About us'),
      '/contact-us': trustPage('Contact us'),
      '/privacy-policy': trustPage('Privacy policy'),
    });
    assert.equal(trust.status, 'pass', trust.evidence);
  });

  it('takes a page with exactly the minimum text when the first URL fails', async () => {
    const { trust } = await scan('https://plain.example', {
      '/': { headers: html, chunks: [home('')] },
      '/about-us': {
        headers: html,
        chunks: [`<html lang="en"><body><main><p>${'a'.repeat(200)}</p></main></body></html>`],
      },
    });
    assert.match(trust.evidence, /own for: about \(\S+\)\. It found/);
  });

  it('tries the root path when the linked page is a stub or an error page', async () => {
    const { trust } = await scan('https://plain.example', {
      '/': {
        headers: html,
        chunks: [home('<a href="/about-stub">About</a> <a href="/gone">Contact</a>')],
      },
      '/about-stub': { headers: html, chunks: ['<html lang="en"><body>hi</body></html>'] },
      '/about': trustPage('About'),
      '/gone': {
        status: 404,
        headers: html,
        chunks: [page('Contact', copy('This page moved. Search the site or go back home. '))],
      },
      '/contact': trustPage('Contact'),
    });
    assert.match(trust.evidence, /own for: about \(\S+\), contact \(\S+\)\. It found/);
  });

  it('tries the root path when the linked page is the homepage again', async () => {
    const homepage = home('<a href="/info">About</a>');
    const { trust } = await scan('https://plain.example', {
      '/': { headers: html, chunks: [homepage] },
      '/info': { headers: html, chunks: [homepage] },
      '/about': trustPage('About'),
    });
    assert.match(trust.evidence, /own for: about \(\S+\)\. It found/);
  });

  it('does not take a copy of the homepage for a trust page on a scan of another page', async () => {
    const homepage = home('');
    const { fetch } = routedFetch({
      '/': { headers: html, chunks: [homepage] },
      '/about-us': { headers: html, chunks: [homepage] },
      '/pricing': trustPage('Pricing'),
    });
    const options = { fetch, resolveDns: stubResolver({}), uaProbes: false };
    const origin = await scanOrigin('https://plain.example', options);
    const report = await scanPage('https://plain.example/pricing', origin, options);
    const trust = requireCheck(report, 'trust-pages');
    assert.equal(trust.status, 'fail', trust.evidence);
  });

  it('does not credit a copy of the homepage at the first trust URL on a scan of another page', async () => {
    const homepage = home('');
    const { fetch } = routedFetch({
      '/': { headers: html, chunks: [homepage] },
      '/about': { headers: html, chunks: [homepage] },
      '/pricing': trustPage('Pricing'),
    });
    const options = { fetch, resolveDns: stubResolver({}), uaProbes: false };
    const origin = await scanOrigin('https://plain.example', options);
    const report = await scanPage('https://plain.example/pricing', origin, options);
    const trust = requireCheck(report, 'trust-pages');
    assert.equal(trust.status, 'fail', trust.evidence);
  });

  it('requests a linked trust page once when the interior sample also picks it', async () => {
    const { urls } = await scan('https://plain.example', {
      '/': {
        headers: html,
        chunks: [
          home(
            '<a href="/company/about">About</a> <a href="/company/contact">Contact</a> ' +
              '<a href="/legal/privacy">Privacy</a>',
          ),
        ],
      },
      '/company/about': trustPage('About'),
      '/company/contact': trustPage('Contact'),
      '/legal/privacy': trustPage('Privacy'),
    });
    for (const path of ['/company/about', '/company/contact', '/legal/privacy']) {
      assert.equal(count(urls, path), 1, path);
    }
  });

  it('tries only the primary path under the locale prefix', async () => {
    const { urls } = await scan('https://docs.example', {
      '/': { status: 302, headers: { location: '/en-US/' }, chunks: [] },
      '/en-US/': { headers: html, chunks: [home('')] },
    });
    assert.equal(count(urls, '/en-US/about'), 1);
    assert.equal(count(urls, '/en-US/about-us'), 0);
  });
});

describe('readiness: the page text that a check reads', () => {
  const html = { 'content-type': 'text/html' };
  const textPage = (chars: number): Route => ({
    headers: html,
    chunks: [`<html><body><main><p>${'x'.repeat(chars)}</p></main></body></html>`],
  });

  it('credits /pricing from 200 characters of text', async () => {
    const shop: Route = {
      headers: html,
      chunks: [
        `<html lang="en"><head><title>Shop</title></head><body><main><h1>Shop</h1>
        <p>${'Boots for every trail. '.repeat(20)}</p><button>Add to cart</button></main></body></html>`,
      ],
    };
    const status = async (chars: number): Promise<string> => {
      const report = await scanRoutes(
        'https://shop.example',
        { '/': shop, '/pricing': textPage(chars) },
        { uaProbes: false },
      );
      return requireCheck(report, 'pricing-discoverable').status;
    };

    assert.equal(await status(200), 'pass');
    assert.equal(await status(199), 'fail');
  });

  it('counts a page that llms.txt links to as readable from 200 characters of text', async () => {
    const evidence = async (chars: number): Promise<string> => {
      const report = await scanRoutes('https://store.example', {
        ...GOOD_ROUTES,
        '/docs': textPage(chars),
      });
      return requireCheck(report, 'llms-quality').evidence;
    };

    assert.match(
      await evidence(200),
      /The 2 links that the scanner requested gave readable content$/,
    );
    assert.match(
      await evidence(199),
      /1 of the 2 links that the scanner requested gave no readable content: https:/,
    );
  });

  it('reads no content from the body of an error page', async () => {
    const errorPage: Route = {
      status: 500,
      headers: html,
      chunks: [
        `<html lang="en"><head><title>Error</title>
        <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Shop"}</script>
        </head><body><main><h1>Error</h1><p>${'The server failed. '.repeat(40)}</p></main></body></html>`,
      ],
    };
    const report = await scanRoutes(
      'https://down.example',
      { '/': errorPage },
      { uaProbes: false },
    );
    const statuses = ['heading-hierarchy', 'json-ld', 'context-budget'].map(
      (id) => `${id}: ${requireCheck(report, id).status}`,
    );

    assert.deepEqual(statuses, ['heading-hierarchy: fail', 'json-ld: fail', 'context-budget: na']);
  });
});

describe('readiness: one parse per page body', () => {
  it('parses each page body one time in a scan', async () => {
    const page = (name: string, extra = ''): string =>
      `<html lang="en"><head><title>${name}</title></head><body><main><h1>${name}</h1>
      <p>${`Copy of the ${name} page. `.repeat(20)}</p>${extra}</main></body></html>`;
    const bodies: Readonly<Record<string, string>> = {
      '/': page(
        'home',
        '<a href="/about">About</a><a href="/blog/post">Post</a><button>Add to cart</button>',
      ),
      '/about': page('about'),
      '/contact': page('contact'),
      '/privacy': page('privacy'),
      '/pricing': page('pricing'),
      '/cart': page('cart'),
      '/blog/post': page('post'),
    };
    const softNotFound = page('not found');
    const site = (async (input: string) =>
      new Response(bodies[new URL(input).pathname] ?? softNotFound, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })) as unknown as typeof fetch;

    const parse = vi.spyOn(HtmlDocument, 'parse');
    let parsed: string[];
    try {
      await scanWithFetch('https://shop.example', site, { uaProbes: false });
      parsed = parse.mock.calls.map(([html]) => html).filter((html) => html !== '');
    } finally {
      parse.mockRestore();
    }

    const nameOf = (html: string): string => /<title>(.*?)<\/title>/.exec(html)?.[1] ?? html;
    assert.deepEqual(parsed.map(nameOf).sort(), [
      'about',
      'cart',
      'contact',
      'home',
      'not found',
      'post',
      'pricing',
      'privacy',
    ]);
  });
});
