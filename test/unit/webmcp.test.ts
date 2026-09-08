/**
 * WebMCP detection.
 *
 * Precision is the point here. Sites that write ABOUT WebMCP put the API name
 * in prose, meta keywords, code samples, script comments and string literals,
 * and reporting those as implementations was a real false positive found by
 * running this against live sites.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { stripJsCommentsAndStrings } from '../../src/readiness/emerging.js';
import type { EmergingSignal, ReadinessReport } from '../../src/readiness/types.js';
import { MINIMAL_HOME } from '../support/fixtures.js';
import { scanRoutes } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

const fixture = (name: string): string =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

function webmcpSignal(report: ReadinessReport): EmergingSignal | undefined {
  return report.buckets.emerging.signals.find((signal) => signal.id === 'webmcp');
}

interface ScanWith {
  manifest?: string;
  probePage?: (url: string) => Promise<{ tools?: { name?: string }[] }>;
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
    ...(options.probePage === undefined ? {} : { probePage: options.probePage }),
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

  it('says what it could not see when no hook is supplied', async () => {
    const report = await scanPage(fixture('webmcp-declarative.html'));
    assert.match(
      webmcpSignal(report)?.evidence ?? '',
      /registered by JavaScript at runtime are not visible/,
    );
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
