/**
 * WebMCP detection. Precision is the purpose here: a site that writes about WebMCP has the API name
 * in text, meta keywords, code samples, script comments and string literals, and the scan must not
 * report those as implementations.
 */

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';

import { stripJsCommentsAndStrings } from '../../src/readiness/emerging.js';
import { scanOrigin, scanPage as scanSitePage } from '../../src/readiness/index.js';
import type { ReadinessOptions } from '../../src/readiness/index.js';
import type { EmergingSignal, ReadinessReport } from '../../src/readiness/report.js';
import { assertLinearCost } from '../support/cost.js';
import { MINIMAL_HOME } from '../support/fixtures.js';
import { stubResolver } from '../support/net.js';
import { routedFetch, scanRoutes } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

const fixture = (name: string): string =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

function webmcpSignal(report: ReadinessReport): EmergingSignal | undefined {
  return report.buckets.emerging.signals.find((signal) => signal.id === 'webmcp');
}

interface ScanWith {
  manifest?: string;
  probePage?: (url: string) => Promise<unknown>;
}

async function scanPage(home: string, options: ScanWith = {}): Promise<ReadinessReport> {
  const routes: Record<string, Routes[string]> = {
    '/': { headers: { 'content-type': 'text/html' }, chunks: [home] },
  };
  if (options.manifest !== undefined) {
    routes['/.well-known/webmcp.json'] = { chunks: [options.manifest] };
  }
  return scanRoutes('https://site.example', routes, {
    uaProbes: false,
    // Cast because the declared option type already constrains a TypeScript
    // caller's return value; the validation being exercised defends against a
    // JavaScript caller, which is the only one that can break the contract.
    ...(options.probePage === undefined
      ? {}
      : { probePage: options.probePage as NonNullable<ReadinessOptions['probePage']> }),
  });
}

describe('WebMCP: the routes a fetch-based scan can see', () => {
  it('detects the well-known manifest', async () => {
    const report = await scanPage(MINIMAL_HOME, {
      manifest: JSON.stringify({ tools: [{ name: 'search' }] }),
    });
    assert.match(webmcpSignal(report)?.evidence ?? '', /manifest at \/\.well-known\/webmcp\.json/);
  });

  it('detects document.modelContext and the origin trial navigator.modelContext', async () => {
    const current = await scanPage(fixture('webmcp-imperative.html'));
    assert.match(webmcpSignal(current)?.evidence ?? '', /in-page script registration/);

    const legacy = await scanPage(
      fixture('webmcp-imperative.html').replace('document.modelContext', 'navigator.modelContext'),
    );
    assert.ok(webmcpSignal(legacy), 'origin-trial sites still count');
  });

  it('detects optional chaining on the registration call', async () => {
    const report = await scanPage(
      '<html><body><main><h1>App</h1></main>' +
        '<script>document.modelContext?.registerTool({ name: "book" });</script></body></html>',
    );
    assert.match(webmcpSignal(report)?.evidence ?? '', /in-page script registration/);
  });

  it('counts declarative form annotations, quoted or not', async () => {
    const quoted = await scanPage(
      '<html><body><form toolname="checkOrder" tooldescription="Check an order.">' +
        '<input name="id"><button type="submit">Go</button></form></body></html>',
    );
    assert.match(webmcpSignal(quoted)?.evidence ?? '', /1 declarative form tool/);

    const unquoted = await scanPage(
      '<html><body><form toolname=checkOrder tooldescription="Check an order.">' +
        '<input name=id><button type=submit>Go</button></form></body></html>',
    );
    assert.match(webmcpSignal(unquoted)?.evidence ?? '', /1 declarative form tool/);

    const many = await scanPage(fixture('webmcp-declarative.html'));
    assert.match(webmcpSignal(many)?.evidence ?? '', /3 declarative form tool/);
  });

  it('reports nothing when WebMCP is absent', async () => {
    assert.equal(webmcpSignal(await scanPage(MINIMAL_HOME)), undefined);
  });
});

describe('WebMCP: the text of each route', () => {
  const page = (body: string): string => `<html lang="en"><body>${body}</body></html>`;
  const BLIND_SPOT =
    '; tools registered by JavaScript at runtime are not visible to a fetch-based scan';

  it('counts only the forms with a tool name that is not empty', async () => {
    const forms =
      '<form toolname="search"></form><form toolname="  "></form><form toolname></form>';
    assert.equal(
      webmcpSignal(await scanPage(page(forms)))?.evidence,
      `WebMCP: 1 declarative form tool(s)${BLIND_SPOT}`,
    );
    assert.equal(webmcpSignal(await scanPage(page('<form toolname=""></form>'))), undefined);
  });

  it.each([
    ['application/mcp', true],
    ['application/mcp+json', true],
    [' Application/MCP ', true],
    ['application/mcpx', false],
    ['text/application/mcp', false],
  ])('reads a script of type "%s" with contents as a registration: %s', async (type, found) => {
    const report = await scanPage(page(`<script type="${type}">{"tools":[]}</script>`));
    assert.equal(
      webmcpSignal(report)?.evidence,
      found ? `WebMCP: in-page script registration${BLIND_SPOT}` : undefined,
    );
  });

  it('joins two routes with a semicolon', async () => {
    const both =
      '<form toolname="search"></form><script type="application/mcp">{"tools":[]}</script>';
    assert.equal(
      webmcpSignal(await scanPage(page(both)))?.evidence,
      `WebMCP: 1 declarative form tool(s); in-page script registration${BLIND_SPOT}`,
    );
  });

  it('reads an empty script of the MCP type as no registration', async () => {
    const report = await scanPage(page('<script type="application/mcp+json">  </script>'));
    assert.equal(webmcpSignal(report), undefined);
  });

  it('gives the first four names of the tools that a browser saw', async () => {
    const withTools = async (tools: unknown[]): Promise<string | undefined> =>
      webmcpSignal(await scanPage(MINIMAL_HOME, { probePage: async () => ({ tools }) }))?.evidence;
    const named = (count: number): { name: string }[] =>
      ['a', 'b', 'c', 'd', 'e'].slice(0, count).map((name) => ({ name }));

    assert.equal(await withTools(named(2)), 'WebMCP: 2 tool(s) registered at runtime (a, b)');
    assert.equal(await withTools(named(4)), 'WebMCP: 4 tool(s) registered at runtime (a, b, c, d)');
    assert.equal(
      await withTools(named(5)),
      'WebMCP: 5 tool(s) registered at runtime (a, b, c, d, …)',
    );
    assert.equal(
      await withTools([{ name: '' }, { description: 'no name' }]),
      'WebMCP: 2 tool(s) registered at runtime',
    );
    assert.equal(await withTools([]), undefined);
  });
});

describe('WebMCP: writing about it is not implementing it', () => {
  it('ignores code samples in a tutorial page', async () => {
    const report = await scanPage(fixture('webmcp-tutorial.html'));
    assert.equal(webmcpSignal(report), undefined);
  });

  it('ignores the API name in prose and meta keywords', async () => {
    const marketing =
      '<!doctype html><html lang="en"><head><title>WebMCP directory</title>' +
      '<meta name="keywords" content="WebMCP, MCP, document.modelContext, navigator.modelContext, AI agents">' +
      '</head><body><main><h1>Everything about document.modelContext</h1>' +
      '<p>Sites can call document.modelContext.registerTool to expose tools.</p></main></body></html>';
    assert.equal(webmcpSignal(await scanPage(marketing)), undefined);
  });

  it('ignores a mention inside a script comment or a string literal', async () => {
    const talksAboutIt =
      '<!doctype html><html lang="en"><head><title>Directory</title></head><body>' +
      '<main><h1>WebMCP directory</h1></main>' +
      '<script>\n// a site that has document.modelContext but never calls registerTool()\n' +
      'const blurb = "we support document.modelContext.registerTool as the primary path";\n</script>' +
      '</body></html>';
    assert.equal(webmcpSignal(await scanPage(talksAboutIt)), undefined);
  });

  it('strips a large minified script in linear time', async () => {
    // A slice of the full output for each `/` copies all the text before it, which is quadratic in
    // a bundle. The work is synchronous inside a check, so no deadline and no abort signal can
    // interrupt it.
    const unit = 'var a=b/c;var re=/[\'"]+/g;function f(x){return x/2}';
    await assertLinearCost(
      'a megabyte of minified script',
      20_000,
      (repeats) => unit.repeat(repeats),
      stripJsCommentsAndStrings,
    );
  });

  it('does not let a regex containing a quote eat a minified script', () => {
    // `/['"]/` is an ordinary character class. If its quote opened a string, the strip would
    // consume the text to the next newline, which in a minified script is the rest of the file, and
    // hide a registration after it.
    const minified = 'var q=/[\'"]/g;document.modelContext.registerTool({name:"x"});';
    const stripped = stripJsCommentsAndStrings(minified);
    assert.match(stripped, /document\.modelContext\.registerTool\s*\(/);

    // A `/` inside the class does not end the literal either.
    const withSlash = 'var q=/[/"]/g;document.modelContext.registerTool({name:"x"});';
    assert.match(stripJsCommentsAndStrings(withSlash), /document\.modelContext\.registerTool\s*\(/);

    // Division is still division, not the start of a literal.
    for (const source of ['var r=a/b;var s="gone";', 'var r=(a+b)/c;var s="gone";']) {
      const out = stripJsCommentsAndStrings(source);
      assert.match(out, /var r=/);
      assert.doesNotMatch(out, /gone/);
    }
  });

  it.each([
    ['a line comment, up to the end of the line', 'a // c\nb', 'a \nb'],
    ['a line comment at the end of the script', 'a // c', 'a '],
    ['a block comment', 'a /* c */ b', 'a   b'],
    ['a block comment that does not close', 'a /* c', 'a  '],
    ['a block comment that starts with `/*/`', '/*/ x */ y', '  y'],
    ['a regular expression after `=`', 'x = /ab+c/.test(s)', 'x =  .test(s)'],
    ['a regular expression at the start of the script', '/re/.test(x)', ' .test(x)'],
    ['a regular expression after a keyword', 'return /a/.test(x)', 'return  .test(x)'],
    ['a regular expression with a slash in a class', 'x = /[a/]/; y', 'x =  ; y'],
    ['a regular expression with an escaped slash', String.raw`x = /a\/b/; y`, 'x =  ; y'],
    ['a regular expression that does not close on its line', 'x = /ab\ny', 'x =  \ny'],
    ['a regular expression that does not close', 'x = /ab', 'x =  '],
    ['a regular expression that ends with a backslash', 'x = /a\\', 'x =  '],
    ['each kind of quote', 'a = "x//y" + \'z\' + `t`;', 'a =   +   +  ;'],
    ['a text with an escaped quote', String.raw`a = "x\"y"; b`, 'a =  ; b'],
    ['a text that does not close on its line', 'a = "x\nb', 'a =  \nb'],
    ['a template text over two lines', 'a = `x\ny`; b', 'a =  ; b'],
    ['a text that ends with a backslash', 'a = "x\\', 'a =  '],
  ])('removes %s', (_what, source, expected) => {
    assert.equal(stripJsCommentsAndStrings(source), expected);
  });

  it('keeps a division', () => {
    assert.equal(stripJsCommentsAndStrings('r = a / b / c;'), 'r = a / b / c;');
    assert.equal(stripJsCommentsAndStrings('r = (a + b) / c;'), 'r = (a + b) / c;');
  });

  it('strips comments and strings without eating real code', () => {
    const source = [
      '// document.modelContext.registerTool() in a comment',
      '/* and document.modelContext.registerTool() in a block */',
      'const note = "document.modelContext.registerTool";',
      'document.modelContext.registerTool({ name: "real" });',
    ].join('\n');
    const stripped = stripJsCommentsAndStrings(source);
    assert.equal(stripped.split('document.modelContext.registerTool').length - 1, 1);
  });
});

describe('WebMCP: the runtime blind spot is stated, not hidden', () => {
  it('enumerates runtime tools when a browser hook is supplied', async () => {
    const report = await scanPage(MINIMAL_HOME, {
      probePage: async () => ({ tools: [{ name: 'addToCart' }, { name: 'trackOrder' }] }),
    });
    const evidence = webmcpSignal(report)?.evidence ?? '';
    assert.match(evidence, /2 tool\(s\) registered at runtime/);
    assert.match(evidence, /addToCart, trackOrder/);
    assert.doesNotMatch(evidence, /not visible to a fetch-based scan/);
  });

  it('gives the hook the URL of the scanned page, not the origin', async () => {
    const routes = routedFetch({
      '/': { headers: { 'content-type': 'text/html' }, chunks: [MINIMAL_HOME] },
      '/products/a': { headers: { 'content-type': 'text/html' }, chunks: [MINIMAL_HOME] },
    });
    const options = { resolveDns: stubResolver({}), uaProbes: false, fetch: routes.fetch };
    const origin = await scanOrigin('https://site.example', options);
    const probed: string[] = [];
    await scanSitePage('https://site.example/products/a', origin, {
      ...options,
      probePage: async (url) => {
        probed.push(url);
        return { tools: [] };
      },
    });
    assert.deepEqual(probed, ['https://site.example/products/a']);
  });

  it('says what it could not see when no hook is supplied', async () => {
    const report = await scanPage(fixture('webmcp-declarative.html'));
    assert.match(
      webmcpSignal(report)?.evidence ?? '',
      /registered by JavaScript at runtime are not visible/,
    );
  });

  it('treats a malformed hook result as no result, and says so', async () => {
    // The scan validates the value of the hook. A truthy value of the wrong shape must not remove
    // the blind-spot sentence, and a wrong `tools` type must not throw inside the detector and lose
    // the tools in the markup.
    const malformed: [string, unknown][] = [
      ['a JSON string', JSON.stringify({ tools: [{ name: 'addToCart' }] })],
      ['tools as a string', { tools: 'addToCart' }],
      ['tools as a number', { tools: 42 }],
    ];

    for (const [label, value] of malformed) {
      const report = await scanPage(fixture('webmcp-declarative.html'), {
        probePage: async () => value,
      });
      const evidence = webmcpSignal(report)?.evidence ?? '';
      assert.match(evidence, /declarative form tool/, `${label}: the markup signal must survive`);
      assert.match(evidence, /not visible to a fetch-based scan/, label);
      assert.ok(
        report.warnings.some((warning) => warning.includes('probePage')),
        `${label}: a hook that returned nothing usable must be reported`,
      );
    }

    // A well-formed result still removes the disclosure, because the hook measured the page.
    const measured = await scanPage(fixture('webmcp-declarative.html'), {
      probePage: async () => ({ tools: [{ name: 'addToCart' }] }),
    });
    const evidence = webmcpSignal(measured)?.evidence ?? '';
    assert.match(evidence, /addToCart/);
    assert.doesNotMatch(evidence, /not visible to a fetch-based scan/);
  });

  it('degrades to the fetch-only view when the hook throws, and says so in a warning', async () => {
    const report = await scanPage(fixture('webmcp-declarative.html'), {
      probePage: async () => {
        throw new Error('browser crashed');
      },
    });
    const evidence = webmcpSignal(report)?.evidence ?? '';
    assert.match(evidence, /3 declarative form tool/, 'the scan survives a broken hook');
    assert.match(evidence, /not visible to a fetch-based scan/);
    assert.ok(
      report.warnings.some((warning) => warning.includes('probePage')),
      'and the failure is reported rather than swallowed',
    );
  });
});

describe('WebMCP: the browser hook leaves nothing running after the scan', () => {
  const openTimers = (): number =>
    process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length;

  it('clears the timer and the abort listener of the hook signal', async () => {
    const caller = new AbortController();
    const before = openTimers();
    await scanRoutes(
      'https://site.example',
      { '/': { headers: { 'content-type': 'text/html' }, chunks: [MINIMAL_HOME] } },
      {
        uaProbes: false,
        signal: caller.signal,
        probePage: async () => ({ tools: [] }),
      },
    );
    assert.equal(openTimers(), before, 'no timer outlives the scan');
    assert.equal(getEventListeners(caller.signal, 'abort').length, 0, 'no listener outlives it');
  });
});

describe('WebMCP: a storefront platform that switches it on for everyone', () => {
  // Shopify writes this block on every storefront, then loads an adapter that
  // registers the declared tools at runtime. The registration is invisible to a
  // fetch-based scan; the declaration is plain markup and names the tools.
  const SHOPIFY_HOME = `<html lang="en"><head><title>Shop</title>
<script>
  window.Shopify = window.Shopify || {};
  window.Shopify.MCP = window.Shopify.MCP || {};
  window.Shopify.MCP.enabled = true;
  window.Shopify.MCP.shop = "demo.myshopify.com";
  window.Shopify.MCP.mcpEndpoint = "https:\\/\\/shop.example\\/api\\/mcp";
  window.Shopify.MCP.tools = [{"name":"search_shop_catalog","description":"Search products","inputSchema":{"type":"object","properties":{"query":{"type":"string","description":"a ] bracket in a string"}},"required":["query"]}},{"name":"search_shop_policies_and_faqs","description":"Policies","inputSchema":{"type":"object"}}];
</script>
<script>(()=>{var d="shopify:webmcp_adapter_loaded";function u(){return typeof(document.modelContext||navigator?.modelContext)?.registerTool=="function"}})();</script>
</head><body><main><h1>Shop</h1><p>${'Real copy. '.repeat(60)}</p></main></body></html>`;

  it('reports the declared tools as a WebMCP route and the endpoint as MCP evidence', async () => {
    const report = await scanRoutes(
      'https://shop.example',
      { '/': { headers: { 'content-type': 'text/html' }, chunks: [SHOPIFY_HOME] } },
      { uaProbes: false },
    );
    const webmcp = report.buckets.emerging.signals.find((signal) => signal.id === 'webmcp');
    assert.ok(webmcp !== undefined, 'the webmcp signal should fire');
    assert.match(
      webmcp.evidence,
      /Shopify storefront adapter declaring 2 tool\(s\) \(search_shop_catalog, search_shop_policies_and_faqs\)/,
    );

    const mcp = report.checks.find((check) => check.id === 'mcp-discovery');
    assert.equal(mcp?.status, 'partial');
    assert.match(mcp?.evidence ?? '', /https:\/\/shop\.example\/api\/mcp/);
  });

  /** The WebMCP evidence and the MCP discovery result for one storefront script. */
  async function storefront(script: string): Promise<{ webmcp: string; discovery: string }> {
    const home = `<html lang="en"><head><title>Shop</title><script>
  window.Shopify.MCP.enabled = true;
  ${script}
</script></head><body><main><h1>Shop</h1><p>${'Real copy. '.repeat(60)}</p></main></body></html>`;
    const report = await scanRoutes(
      'https://shop.example',
      { '/': { headers: { 'content-type': 'text/html' }, chunks: [home] } },
      { uaProbes: false },
    );
    const webmcp = report.buckets.emerging.signals.find((signal) => signal.id === 'webmcp');
    const discovery = report.checks.find((check) => check.id === 'mcp-discovery');
    return {
      webmcp: webmcp?.evidence ?? '',
      discovery: `${discovery?.status ?? 'missing'}: ${discovery?.evidence ?? ''}`,
    };
  }
  const tools = (list: string): string => `window.Shopify.MCP.tools = ${list};`;

  it.each([
    ['no tool list', '', 'declaring 0 tool(s)'],
    ['a tool list that does not close', tools('[{"name":"search"}'), 'declaring 0 tool(s)'],
    ['a tool list that is no JSON', tools('[search, cart]'), 'declaring 0 tool(s)'],
    [
      'entries without a name',
      tools('[{"name":"search"}, {"name":7}, "text", {"name":""}, {"title":"x"}, {"name":"cart"}]'),
      'declaring 2 tool(s) (search, cart)',
    ],
    [
      'a quote and a bracket in a text',
      tools(String.raw`[{"name":"a\"]b","description":"[{"}, {"name":"second"}]`),
      'declaring 2 tool(s) (a"]b, second)',
    ],
    [
      'more than three tools',
      tools('[{"name":"a"},{"name":"b"},{"name":"c"},{"name":"d"}]'),
      'declaring 4 tool(s) (a, b, c, …)',
    ],
  ])('reads the tool names from %s', async (_what, script, declared) => {
    const { webmcp } = await storefront(script);
    assert.ok(
      webmcp.includes(`Shopify storefront adapter ${declared}`) &&
        !webmcp.includes(`${declared} (`) &&
        !webmcp.includes(`${declared},`),
      webmcp,
    );
  });

  it('reads a tool list up to 1 000 000 characters, and no longer list', async () => {
    const PREFIX = '[{"name":"search","d":"';
    // The list closes at the given offset from its first bracket.
    const closesAt = (offset: number): string =>
      tools(`${PREFIX}${'x'.repeat(offset - PREFIX.length - 2)}"}]`);
    assert.match((await storefront(closesAt(999_999))).webmcp, /declaring 1 tool\(s\) \(search\)/);
    assert.match((await storefront(closesAt(1_000_000))).webmcp, /declaring 0 tool\(s\)/);
  });

  it.each([
    [
      'an escaped URL',
      String.raw`"https:\/\/shop.example\/api\/mcp"`,
      'https://shop.example/api/mcp',
    ],
    ['an http URL', '"http://shop.example/mcp"', 'http://shop.example/mcp'],
  ])('gives the endpoint from %s', async (_what, value, endpoint) => {
    const { discovery } = await storefront(`window.Shopify.MCP.mcpEndpoint = ${value};`);
    assert.ok(
      discovery.startsWith(
        `partial: a script on https://shop.example declares the MCP endpoint ${endpoint} of Shopify, and the site has no discovery document: `,
      ),
      discovery,
    );
  });

  it.each([
    ['no endpoint', ''],
    ['an endpoint that is no http URL', 'window.Shopify.MCP.mcpEndpoint = "javascript:alert(1)";'],
    [
      'an endpoint with a bad escape',
      String.raw`window.Shopify.MCP.mcpEndpoint = "https://shop.example/\x";`,
    ],
    ['a path only', 'window.Shopify.MCP.mcpEndpoint = "/api/mcp";'],
  ])('gives no endpoint for %s', async (_what, script) => {
    const { discovery } = await storefront(script);
    assert.match(discovery, /^fail: /);
    assert.ok(!discovery.includes('declares the MCP endpoint'), discovery);
  });

  it('declares nothing when the flag is off or the block is only mentioned', async () => {
    for (const variant of [
      SHOPIFY_HOME.replace('MCP.enabled = true', 'MCP.enabled = false'),
      `<html><body><p>Set window.Shopify.MCP.enabled = true in your theme to turn on WebMCP.</p></body></html>`,
    ]) {
      const report = await scanRoutes(
        'https://shop.example',
        { '/': { headers: { 'content-type': 'text/html' }, chunks: [variant] } },
        { uaProbes: false },
      );
      assert.equal(
        report.buckets.emerging.signals.some((signal) => signal.id === 'webmcp'),
        false,
      );
    }
  });
});
