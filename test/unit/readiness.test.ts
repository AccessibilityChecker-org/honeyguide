/**
 * Behavioural tests for the readiness audit, run entirely offline against
 * canned responses.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { describe, it, vi } from 'vitest';

import {
  CHECKS,
  CORE_POINTS,
  EMERGING_CAP,
  EMERGING_SIGNALS,
  EXTENDED_POINTS,
  PROBE_USER_AGENTS,
  SCORING_VERSION,
  TIERS,
  checkReadiness,
  normaliseSite,
  scanOrigin,
  scanPage,
  tierForScore,
  verifyCheck,
} from '../../src/readiness/index.js';
import { isChallengePage } from '../../src/readiness/bot-protection.js';
import { CHECK_DEFINITIONS } from '../../src/readiness/checks/registry.js';
import { EMERGING_DETECTORS } from '../../src/readiness/emerging.js';
import { hasApiSurface } from '../../src/readiness/analysis/api-surface.js';
import { parseRobots } from '../../src/readiness/analysis/robots.js';
import { HtmlDocument } from '../../src/html/document.js';
import { discoverMcpEndpoints } from '../../src/readiness/mcp/discovery.js';
import type { ScanContext } from '../../src/readiness/scan-types.js';
import type { StubResponseSpec } from '../support/net.js';
import { assertLinearCost } from '../support/cost.js';
import { honeyguideError } from '../support/errors.js';
import { fetchWith, stubResolver } from '../support/net.js';
import { APP_SHELL, GOOD_ROUTES, RICH_HOME } from '../support/fixtures.js';
import type { Route, Routes } from '../support/readiness.js';
import {
  checksById,
  requireCheck,
  routedFetch,
  scanRoutes,
  scanWithFetch,
  partialResponse,
  partialContext,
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
    const report = await scanWithFetch(
      'https://hostile.example',
      fetchWith(async (url: string) => {
        const path = new URL(url).pathname;
        const body = path === '/robots.txt' ? blockEverything : softShell;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
      }),
    );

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
      fetchWith(async (url: string, init) => {
        const headers = init.headers ?? {};
        const userAgent = headers['user-agent'] ?? '';
        if (blocks.test(userAgent)) {
          return new Response('Forbidden', { status: 403 });
        }
        return routed(url, init);
      });

    const report = await scanWithFetch('https://waf.example', wafFetch(PROBE_NAMES));
    const checks = checksById(report);
    assert.equal(checks['ai-crawler-access']?.status, 'pass', 'robots.txt says allowed');
    assert.equal(checks['agent-ua-reachability']?.status, 'fail', 'the WAF says otherwise');
    assert.match(checks['agent-ua-reachability']?.evidence ?? '', /Claude-User/);

    const one = await scanWithFetch('https://waf.example', wafFetch(/Claude-User/));
    const reach = checksById(one)['agent-ua-reachability'];
    assert.equal(reach?.status, 'partial', reach?.evidence);
    assert.match(reach?.evidence ?? '', /blocked 1 of the 5 agent user agents: Claude-User \(/);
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
    const deadFetch = fetchWith(async () => {
      throw new Error('getaddrinfo ENOTFOUND nope.example');
    });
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
    // A site with no robots.txt allows crawlers by default, with an undeclared policy. The heading
    // must not say "robots.txt tells AI crawlers to stay out".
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
    // `agent-ua-reachability` is `na` with `--no-ua-probes`, which means "not measured", not
    // "passed". The flag must not raise the tier of a site whose WAF blocks each AI crawler.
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
      // Build tools write a comment above the doctype. The HTML test must skip it.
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

  it('counts developer. and api. only as the first label of a subdomain', async () => {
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
    // `\bapi\b` matches "No public api yet.". That line must not change four protocol checks from
    // `na` into `fail`.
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

describe('readiness: a catch-all page is not the page asked for', () => {
  it('credits no page a catch-all site merely echoed', async () => {
    // A site that answers each path with its homepage must not get "/pricing page with real
    // content" or "/cart renders server-side" in the report that flags its soft 404.
    const home = `<html lang="en"><head><title>Shop</title>
      <meta name="description" content="A shop."></head><body><main><h1>Shop</h1>
      <p>${'Real product copy on the homepage. '.repeat(30)}</p>
      <a href="/cart">Cart</a><button>Add to cart</button></main></body></html>`;
    const catchAll = fetchWith(
      async () =>
        new Response(home, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    );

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

describe('readiness: regexes over site-controlled documents', () => {
  it('stays linear on an llms.txt made of blank lines', async () => {
    // A pattern in which `\s` matches a newline is quadratic on blank lines: from each line start,
    // the engine runs to the end of the whitespace and backtracks. The body is untrusted, and no
    // deadline can interrupt a blocked event loop.
    const contextOf = (blankLines: number): ScanContext => {
      const headers = { text: (): string => 'text/plain' };
      const llms = partialResponse({
        ok: true,
        status: 200,
        body: '\n'.repeat(blankLines),
        headers,
      });
      return partialContext({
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
      });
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
      const llms = partialResponse({
        ok: true,
        status: 200,
        body: 'http://'.repeat(prefixes),
        headers,
      });
      return partialContext({
        origin: 'https://x.example',
        finalOrigin: 'https://x.example',
        document: { links: (): [] => [], inlineScriptBodies: (): [] => [], elements: (): [] => [] },
        resources: { llms, mcpJson: llms, mcpCard: llms },
      });
    };

    await assertLinearCost('"http://" prefixes', 32_000, contextOf, discoverMcpEndpoints);
  });

  it('extracts a URL correctly after a character that changes length in lower case', () => {
    // `'İ'.toLowerCase()` is two UTF-16 units, so an index in a lower-case copy does not fit the
    // original. One such character earlier in an llms.txt must not cut the URL to `ttps://…`, which
    // the scan would drop as cross-origin.
    const headers = { text: (): string => 'text/plain' };
    const bodies = [
      'See https://example.com/mcp/v1 for tools.',
      'İstanbul. See https://example.com/mcp/v1 for tools.',
      `${'İ'.repeat(50)} https://example.com/mcp/v1`,
    ];

    for (const body of bodies) {
      const llms = partialResponse({ ok: true, status: 200, body, headers });
      const context = partialContext({
        origin: 'https://example.com',
        finalOrigin: 'https://example.com',
        document: { links: (): [] => [], inlineScriptBodies: (): [] => [], elements: (): [] => [] },
        resources: { llms, mcpJson: llms, mcpCard: llms },
      });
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
    const llms = partialResponse({ ok: true, status: 200, body, headers });
    const context = partialContext({
      origin: 'https://acme.example',
      finalOrigin: 'https://acme.example',
      document: { links: (): [] => [], inlineScriptBodies: (): [] => [], elements: (): [] => [] },
      resources: { llms, mcpJson: llms, mcpCard: llms },
    });

    const urls = discoverMcpEndpoints(context).map((candidate) => candidate.url);
    assert.ok(urls.includes('https://mcp.acme.example/v1'), JSON.stringify(urls));
    assert.ok(urls.includes('https://acme.example/api/mcp'), JSON.stringify(urls));
    assert.ok(!urls.includes('https://acme.example/docs'), JSON.stringify(urls));
  });
});

describe('readiness: challenge-page detection', () => {
  it('is bounded on a body crafted to make the signature backtrack', async () => {
    // `/Access denied \| .* used Cloudflare/` after a cheap prefix that repeats scans the rest of
    // the line from each match position. A crafted body must not block the event loop, because no
    // deadline or abort signal can fire then.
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
    // Without its query, `/product?sku=A1` becomes `/product`, a URL that a CMS that addresses
    // pages by query does not publish. The sample must request the URL that the site linked.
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
    const watchFetch = fetchWith(async (_url: string, init) => {
      if (init.method === 'POST') posted = true;
      return new Response('', { status: 404 });
    });

    await scanWithFetch('https://x.example', watchFetch);
    assert.equal(posted, false, 'no POST by default');

    await scanWithFetch('https://x.example', watchFetch, { probe: true });
    assert.equal(posted, true, 'probe: true issues the MCP POST');
  });

  it('skips the AI-user-agent fetches entirely under uaProbes: false', async () => {
    const seen: string[] = [];
    const watchFetch = fetchWith(async (_url: string, init) => {
      const headers = init.headers ?? {};
      const userAgent = headers['user-agent'] ?? '';
      if (PROBE_NAMES.test(userAgent)) seen.push(userAgent);
      return new Response('not found', { status: 404 });
    });

    const report = await scanWithFetch('https://x.example', watchFetch, { uaProbes: false });
    assert.deepEqual(seen, []);
    const check = checksById(report)['agent-ua-reachability'];
    assert.equal(check?.status, 'na');
    assert.match(check?.evidence ?? '', /--no-ua-probes/);
  });
});

describe('readiness: option validation', () => {
  const validFetch = fetchWith(async () => new Response('ok'));

  it('rejects an unknown option rather than ignoring it', async () => {
    await assert.rejects(
      // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
      () => checkReadiness('example.com', { fetch: validFetch, probes: true }),
      honeyguideError('INVALID_ARGUMENT', { unknownKeys: ['probes'] }),
    );
  });

  it('rejects an option of the wrong type', async () => {
    await assert.rejects(
      // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
      () => checkReadiness('example.com', { fetch: validFetch, probe: 'yes' }),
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
      // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
      () => checkReadiness(42, { fetch: validFetch }),
      honeyguideError('INVALID_ARGUMENT', { path: 'checkReadiness(site)', expected: 'a string' }),
    );
  });

  it('rejects an empty site', async () => {
    await assert.rejects(
      () => checkReadiness('   ', { fetch: validFetch }),
      honeyguideError('INVALID_ARGUMENT', { path: 'checkReadiness(site)', expected: undefined }),
    );
  });

  it('names the function that the caller called in the path of an argument error', async () => {
    await assert.rejects(
      // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
      () => scanOrigin('example.com', { fetch: validFetch, probe: 'yes' }),
      honeyguideError('INVALID_ARGUMENT', { path: 'scanOrigin(options).probe' }),
    );
    await assert.rejects(
      () => verifyCheck('   ', 'llms-txt', { fetch: validFetch }),
      honeyguideError('INVALID_ARGUMENT', { path: 'verifyCheck(site)' }),
    );
    assert.throws(
      () => normaliseSite(42),
      honeyguideError('INVALID_ARGUMENT', { path: 'normaliseSite(site)' }),
    );
  });

  it('rejects a site that is not a domain or URL as an argument error', async () => {
    assert.throws(
      () => normaliseSite('exa mple.com'),
      honeyguideError('INVALID_ARGUMENT', { path: 'normaliseSite(site)' }),
    );
    await assert.rejects(
      () => checkReadiness('exa mple.com', { fetch: validFetch }),
      honeyguideError('INVALID_ARGUMENT', { path: 'checkReadiness(site)' }),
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
    // RFC 9309 matches the product token, not a substring and not a prefix. `robots-parser`
    // implements that rule.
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

describe('readiness: the scoring version', () => {
  it('is in the report of a site scan and of a page scan', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES);
    assert.equal(report.scoringVersion, SCORING_VERSION);

    const { fetch: routed } = routedFetch(GOOD_ROUTES);
    const options = { fetch: routed, resolveDns: stubResolver({}) };
    const origin = await scanOrigin('https://store.example', options);
    const page = await scanPage('https://store.example/about', origin, options);
    assert.equal(page.scoringVersion, SCORING_VERSION);
  });

  // One line for each scoring version. The digest covers the points of each
  // part, the tier thresholds, and the bucket and weight of each check.
  const SCORING_DIGESTS: Readonly<Record<number, string>> = {
    1: '95312baf6d096240',
    2: 'e4a533ec77d974cd',
    // Two more probes of `agent-ua-reachability`. No weight changed, so the digest is the same.
    3: 'e4a533ec77d974cd',
  };

  it('changes when a weight, a bucket, a point total or a tier threshold changes', () => {
    const scoring = {
      points: [CORE_POINTS, EXTENDED_POINTS, EMERGING_CAP],
      tiers: TIERS.map((band) => [band.id, band.minimum]),
      checks: CHECKS.map((check) => [check.id, check.bucket, check.weight]),
    };
    const digest = createHash('sha256').update(JSON.stringify(scoring)).digest('hex').slice(0, 16);
    assert.equal(
      digest,
      SCORING_DIGESTS[SCORING_VERSION],
      'the scoring changed: increase SCORING_VERSION, add its digest here, and add a CHANGELOG line',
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

  it('starts each tier at its documented score', () => {
    const tierOf = (score: number): string => tierForScore(score).id;
    assert.deepEqual([100, 85, 84.9, 65, 64.9, 40, 39.9, 0].map(tierOf), [
      'agent-ready',
      'agent-ready',
      'operable',
      'operable',
      'struggling',
      'struggling',
      'not-ready',
      'not-ready',
    ]);
  });

  it('publishes the metadata of each check and signal, without a function', () => {
    // JSON drops `run`, so this is each definition without its code and its scheduling flag.
    assert.deepEqual(
      CHECKS,
      CHECK_DEFINITIONS.map(({ probesOrigin: _probesOrigin, ...meta }) =>
        JSON.parse(JSON.stringify(meta)),
      ),
    );
    assert.deepEqual(
      EMERGING_SIGNALS.map((signal) => signal.id),
      EMERGING_DETECTORS.map((signal) => signal.id),
    );
    for (const entry of [...CHECKS, ...EMERGING_SIGNALS]) {
      assert.ok(Object.isFrozen(entry));
      for (const value of Object.values(entry)) assert.notEqual(typeof value, 'function');
    }
  });

  it('keeps the scoring profiles when a caller changes the audiences of CHECKS', () => {
    const [first] = CHECKS;
    const definition = CHECK_DEFINITIONS.find((check) => check.id === first?.id);
    assert.ok(first !== undefined && definition !== undefined);
    assert.ok(Object.isFrozen(first.audiences));
    assert.notEqual(first.audiences, definition.audiences);
  });

  it('has unique ids and complete definitions', () => {
    const ids = CHECK_DEFINITIONS.map((check) => check.id);
    assert.equal(new Set(ids).size, ids.length, 'duplicate check id');
    for (const check of CHECK_DEFINITIONS) {
      assert.ok(check.name !== '' && check.remediation !== '');
      assert.ok(typeof check.run === 'function');
      assert.ok(['core', 'extended', 'emerging'].includes(check.bucket));
      const hasWeight = check.bucket === 'emerging' ? check.weight === 0 : check.weight > 0;
      assert.ok(Number.isInteger(check.weight) && hasWeight, `bad weight on ${check.id}`);
    }
  });

  it('has one folder for each check, and each folder is in the registry', () => {
    const folders = readdirSync(new URL('../../src/readiness/checks/', import.meta.url), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    assert.deepEqual(folders.toSorted(), CHECKS.map((check) => check.id).toSorted());
  });

  it('counts a failed emerging detector as absent, and says why in a warning', async () => {
    const signal = EMERGING_DETECTORS[0];
    assert.ok(signal !== undefined);
    const detect = vi.spyOn(signal, 'detect').mockImplementation(() => {
      throw new Error('detector bug');
    });
    try {
      const report = await scanRoutes('https://store.example', GOOD_ROUTES);
      const ids = report.buckets.emerging.signals.map((found) => found.id);
      assert.ok(!ids.includes(signal.id));
      assert.ok(
        report.warnings.includes(`${signal.id} could not be detected: detector bug`),
        report.warnings.join('\n'),
      );
    } finally {
      detect.mockRestore();
    }
  });
});

describe('readiness: DNS is a required control', () => {
  it('refuses to scan when address checks cannot run', async () => {
    const validFetch = fetchWith(async () => new Response('ok'));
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
    return fetchWith(async (url: string, init) => {
      const headers = init.headers ?? {};
      if (PROBE_NAMES.test(headers['user-agent'] ?? '')) {
        return new Response('Too many', { status: 429, headers: { 'retry-after': '0' } });
      }
      return routed(url, init);
    });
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

  it('reads the llms.txt link on the line after a link with no closing parenthesis', async () => {
    const report = await scanRoutes('https://store.example', {
      ...GOOD_ROUTES,
      '/llms.txt': {
        chunks: ['# Example Store\n\n- [Broken](/missing\n- [Docs](https://store.example/docs)\n'],
      },
    });

    assert.match(requireCheck(report, 'llms-quality').evidence, /has 1 links/);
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
    const site = fetchWith(
      async (input: string) =>
        new Response(bodies[new URL(input).pathname] ?? softNotFound, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    );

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
