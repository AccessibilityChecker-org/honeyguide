/**
 * End-to-end CLI tests.
 *
 * `main` returns an exit code instead of calling `process.exit`, so the whole
 * command runs in-process here: argument parsing, the scan, the renderer and
 * the gate. The target is a literal loopback address so no DNS lookup and no
 * real network request happens.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';

import { JSDOM } from 'jsdom';

import { main } from '../../src/cli/main.js';
import { RICH_HOME } from '../support/fixtures.js';
import { routedFetch } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

const TARGET = 'http://127.0.0.1:8080';

const ROUTES: Routes = {
  '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
  '/robots.txt': {
    chunks: ['User-agent: *\nAllow: /\nSitemap: http://127.0.0.1:8080/sitemap.xml\n'],
  },
  '/sitemap.xml': { chunks: ['<urlset/>'] },
};

interface Captured {
  readonly out: string[];
  readonly err: string[];
}

function collector(): {
  output: { log(message: string): void; error(message: string): void };
} & Captured {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    output: {
      log: (message: string) => out.push(message),
      error: (message: string) => err.push(message),
    },
  };
}

// The transport is INJECTED, not swapped in on `globalThis`: the CLI's default
// transport pins DNS answers and ignores the global fetch on purpose, so a test
// that replaced the global would be testing a path the CLI does not take.
let currentFetch: typeof fetch;

beforeEach(() => {
  currentFetch = routedFetch(ROUTES).fetch;
});

afterEach(() => {
  currentFetch = routedFetch(ROUTES).fetch;
});

/** `main`'s dependencies for a test: captured output, no colour, the stub transport. */
function dependenciesFor(sink: ReturnType<typeof collector>): {
  output: ReturnType<typeof collector>['output'];
  colour: boolean;
  fetch: typeof fetch;
} {
  return { output: sink.output, colour: false, fetch: currentFetch };
}

const DOM_ARGS = [TARGET, '--dom', '--allow-private-addresses', '--no-ua-probes'];

/** The `dom` part of the `--json` output for a home page with this `<head>` content. */
async function domSummaryFor(
  head: string,
  jsdom?: NonNullable<Parameters<typeof main>[1]>['jsdom'],
): Promise<Record<string, unknown>> {
  currentFetch = routedFetch({
    ...ROUTES,
    '/': {
      headers: { 'content-type': 'text/html' },
      chunks: [RICH_HOME.replace('<head>', `<head>${head}`)],
    },
  }).fetch;
  const sink = collector();
  const code = await main([...DOM_ARGS, '--json'], {
    ...dependenciesFor(sink),
    ...(jsdom === undefined ? {} : { jsdom }),
  });
  assert.equal(code, 0, sink.err.join('\n'));
  return (JSON.parse(sink.out.join('\n')) as { dom: Record<string, unknown> }).dom;
}

/** A jsdom that reports this major version, as a package of that version does. */
function jsdomVersion(major: number): NonNullable<Parameters<typeof main>[1]>['jsdom'] {
  class Versioned extends JSDOM {
    constructor(html: string, options: ConstructorParameters<typeof JSDOM>[1]) {
      super(html, options);
      Object.defineProperty(this.window.navigator, 'userAgent', {
        value: `Mozilla/5.0 (linux) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/${major}.0.1`,
      });
    }
  }
  return () => Promise.resolve({ JSDOM: Versioned });
}

const THREE_STYLE_SHEETS =
  '<link rel="stylesheet" href="/a.css"><link rel="preload stylesheet" href="/b.css">' +
  '<style>@import url("/c.css"); .menu { display: none }</style><link rel="icon" href="/i.png">';

describe('CLI: --dom says what it cannot measure without a browser', () => {
  it('counts the external style sheets that the scan did not read', async () => {
    // jsdom fetches no style sheet. A class that such a sheet hides stays
    // visible to the rules, so the output must name the gap.
    assert.equal((await domSummaryFor(THREE_STYLE_SHEETS))['unreadStyleSheets'], 3);
    assert.equal(
      (await domSummaryFor('<style>.menu { display: none }</style>'))['unreadStyleSheets'],
      0,
    );
  });

  it('prints the gap in the text report, and prints nothing when there is none', async () => {
    const report = async (head: string): Promise<string> => {
      currentFetch = routedFetch({
        ...ROUTES,
        '/': {
          headers: { 'content-type': 'text/html' },
          chunks: [RICH_HOME.replace('<head>', `<head>${head}`)],
        },
      }).fetch;
      const sink = collector();
      assert.equal(await main(DOM_ARGS, dependenciesFor(sink)), 0);
      return sink.out.join('\n');
    };
    const gap = /! Not measured without a browser: the effect of (\d+ external style sheets?)\./;
    const three = await report(THREE_STYLE_SHEETS);
    assert.equal(gap.exec(three)?.[1], '3 external style sheets');
    assert.match(three, /They can hide an element that has a finding here, and they can give/);
    assert.equal(
      gap.exec(await report('<link rel="stylesheet" href="/a.css">'))?.[1],
      '1 external style sheet',
    );
    assert.doesNotMatch(await report(''), /Not measured/);
  });

  it('gives no findings from a jsdom that has no CSS cascade', async () => {
    // jsdom 25 reported 2,048 links of one real page that a browser hides.
    const dom = await domSummaryFor('', jsdomVersion(30));
    assert.deepEqual(Object.keys(dom), ['error']);
    assert.match(String(dom['error']), /jsdom 30 .*31 or later/);
  });

  it('gives findings from a jsdom after the first one with a cascade', async () => {
    const dom = await domSummaryFor('', jsdomVersion(32));
    assert.deepEqual(Object.keys(dom), ['violations', 'incomplete', 'unreadStyleSheets']);
  });

  it('runs the DOM rules only when the command has --dom', async () => {
    const sink = collector();
    await main(
      [TARGET, '--json', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    assert.equal((JSON.parse(sink.out.join('\n')) as { dom: unknown }).dom, null);
  });

  it('says that jsdom is missing when the package is not installed', async () => {
    const dom = await domSummaryFor('', () => Promise.reject(new Error('Cannot find package')));
    assert.match(String(dom['error']), /^jsdom not installed/);
  });
});

describe('CLI: --dom is bounded by the flags the banner promised', () => {
  it('applies --deadline to the DOM phase, not a hidden 30-second budget', async () => {
    // `runDomScan` built its own budget from constants and never saw `args`,
    // so `--deadline=2000` was honoured for the audit and ignored for the
    // phase that followed it. The DOM fetch is the only one that stalls here.
    // One slow audit request, so most of the deadline is already spent by the
    // time the DOM phase starts. A DOM phase given a FRESH budget of the same
    // size would then run for another full deadline.
    const stalling: typeof fetch = (async (url: string, init: RequestInit) => {
      const agent = (init.headers as Record<string, string> | undefined)?.['user-agent'] ?? '';
      if (agent.startsWith('Honeyguide-DOM')) {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        });
      }
      if (url.endsWith('/robots.txt')) {
        await new Promise((resolve) => setTimeout(resolve, 1_800));
      }
      return routedFetch(ROUTES).fetch(url, init);
    }) as unknown as typeof fetch;

    currentFetch = stalling;
    const sink = collector();
    const started = Date.now();
    const code = await main(
      [TARGET, '--dom', '--deadline=3000', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    const elapsed = Date.now() - started;

    assert.equal(code, 0, sink.out.join('\n'));
    // Bounded by the wall clock the banner printed, not by a second budget of
    // the same size: the audit spent ~1.9s of the 3s, so the DOM phase gets
    // what is left, and the whole command stays inside roughly one deadline.
    assert.ok(elapsed < 4_000, `the DOM phase got its own deadline: took ${elapsed}ms`);
    assert.match(sink.err.join('\n'), /at most 3s/);
  });
});

describe('CLI: end to end', () => {
  it('prints a report and exits 0 when the gate passes', async () => {
    const sink = collector();
    const code = await main(
      [TARGET, '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    const report = sink.out.join('\n');
    assert.equal(code, 0, report);
    assert.match(report, /\/ 100/);
    assert.match(report, /Discovery/);
    assert.match(report, /Site reachable over plain HTTP/);
    assert.match(report, /Start with these/);
  });

  it('emits parseable JSON under --json and nothing else on stdout', async () => {
    const sink = collector();
    const code = await main(
      [TARGET, '--json', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    assert.equal(code, 0);
    const parsed: unknown = JSON.parse(sink.out.join('\n'));
    assert.equal(typeof parsed, 'object');
    const report = parsed as { version: number; checks: unknown[]; site: string };
    assert.equal(report.version, 1);
    assert.equal(report.site, TARGET);
    assert.equal(report.checks.length, 37);
  });

  it('exits 1 when the score gate fails, and says which gate', async () => {
    const sink = collector();
    const code = await main(
      [TARGET, '--fail-on=99', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    assert.equal(code, 1);
    assert.match(sink.err.join('\n'), /gate failed: score below 99/);
  });

  it('exits 2 on a bad flag without scanning anything', async () => {
    const sink = collector();
    const code = await main(['--nonsense', TARGET], dependenciesFor(sink));
    assert.equal(code, 2);
    assert.match(sink.err.join('\n'), /unknown option --nonsense/);
  });

  it('exits 2 with the error code when the target cannot be reached', async () => {
    currentFetch = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const sink = collector();
    const code = await main(
      ['http://127.0.0.1:9', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    assert.equal(code, 2);
    assert.match(sink.err.join('\n'), /could not reach/);
    assert.match(sink.err.join('\n'), /TARGET_UNREACHABLE/);
  });

  it('refuses a private target unless told it is allowed', async () => {
    const sink = collector();
    const code = await main([TARGET, '--no-ua-probes'], dependenciesFor(sink));
    assert.equal(code, 2);
    assert.match(sink.err.join('\n'), /will not scan .*loopback address/);
  });

  it('prints usage for --help and exits 0', async () => {
    const sink = collector();
    assert.equal(await main(['--help'], dependenciesFor(sink)), 0);
    assert.match(sink.err.join('\n'), /usage: honeyguide/);
  });

  it('prints usage and exits 2 when given nothing', async () => {
    const sink = collector();
    assert.equal(await main([], dependenciesFor(sink)), 2);
  });
});

describe('CLI: the default transport', () => {
  it('scans over the pinned transport when no fetch is injected', async () => {
    // Every other case injects a transport, which is the one path the CLI's
    // default does NOT take. This one lets `main` build its own.
    const { createServer } = await import('node:http');
    const server = createServer((request, response) => {
      const body = request.url === '/' ? RICH_HOME : 'not here';
      response.writeHead(request.url === '/' ? 200 : 404, { 'content-type': 'text/html' });
      response.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    try {
      const sink = collector();
      const code = await main(
        [
          `http://127.0.0.1:${address.port}`,
          '--allow-private-addresses',
          '--no-ua-probes',
          '--json',
        ],
        { output: sink.output, colour: false },
      );
      const report = JSON.parse(sink.out.join('\n')) as { coverage: { requestsMade: number } };
      assert.ok(code === 0 || code === 1, `exit ${code}: ${sink.err.join('\n')}`);
      assert.ok(report.coverage.requestsMade > 20, 'the scan ran over the real transport');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
