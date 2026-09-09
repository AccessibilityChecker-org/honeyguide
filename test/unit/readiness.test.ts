/**
 * Behavioural tests for the readiness audit, run entirely offline against
 * canned responses.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CHECKS, CORE_POINTS, checkReadiness } from '../../src/readiness/index.js';
import { isRootDisallowed, parseRobots } from '../../src/readiness/support.js';
import { stubResolver } from '../support/net.js';
import { APP_SHELL, GOOD_ROUTES, RICH_HOME } from '../support/fixtures.js';
import { checksById, routedFetch, scanRoutes, scanWithFetch } from '../support/readiness.js';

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
    assert.match(checks['context-budget']?.evidence ?? '', /3 page\(s\) measured/);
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
    assert.match(checks['server-rendered-content']?.evidence ?? '', /client-rendered/);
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
    const wafFetch = (async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const userAgent = headers['user-agent'] ?? '';
      if (/ClaudeBot|GPTBot|PerplexityBot/i.test(userAgent)) {
        return new Response('Forbidden', { status: 403 });
      }
      return routed(url, init);
    }) as unknown as typeof fetch;

    const report = await scanWithFetch('https://waf.example', wafFetch);
    const checks = checksById(report);
    assert.equal(checks['ai-crawler-access']?.status, 'pass', 'robots.txt says allowed');
    assert.equal(checks['agent-ua-reachability']?.status, 'fail', 'the WAF says otherwise');
    assert.match(checks['agent-ua-reachability']?.evidence ?? '', /ClaudeBot/);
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
      /could not reach https:\/\/nope\.example/,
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
    assert.match(check?.evidence ?? '', /server-rendered with no scripts/);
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
      if (/ClaudeBot|GPTBot|PerplexityBot/i.test(userAgent)) seen.push(userAgent);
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
      /unknown option\(s\): probes/,
    );
  });

  it('rejects an option of the wrong type', async () => {
    await assert.rejects(
      () => checkReadiness('example.com', { fetch: validFetch, probe: 'yes' } as never),
      /probe must be a boolean, received a string/,
    );
  });

  it('rejects an out-of-range numeric option', async () => {
    await assert.rejects(
      () => checkReadiness('example.com', { fetch: validFetch, maxConcurrent: 0 }),
      /maxConcurrent must be at least 1/,
    );
  });

  it('rejects a site that is not a string', async () => {
    await assert.rejects(
      () => checkReadiness(42 as never, { fetch: validFetch }),
      /checkReadiness\(site\) must be a string/,
    );
  });

  it('rejects an empty site', async () => {
    await assert.rejects(
      () => checkReadiness('   ', { fetch: validFetch }),
      /checkReadiness\(site\) must not be empty/,
    );
  });
});

describe('readiness: robots.txt parsing', () => {
  it('honours specific-group precedence over the wildcard group', () => {
    const groups = parseRobots('User-agent: *\nDisallow: /\nUser-agent: ClaudeBot\nAllow: /\n');
    assert.equal(isRootDisallowed(groups, 'ClaudeBot'), false);
    assert.equal(isRootDisallowed(groups, 'GPTBot'), true);
  });

  it('survives a malformed file without throwing', () => {
    const groups = parseRobots('nonsense\n\n:::\nDisallow: /x\nUser-agent:\n');
    assert.ok(Array.isArray(groups));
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
      assert.ok(['core', 'extended'].includes(check.bucket));
      assert.ok(Number.isInteger(check.weight) && check.weight > 0, `bad weight on ${check.id}`);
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
      /will not scan https:\/\/example\.com/,
    );
  });
});
