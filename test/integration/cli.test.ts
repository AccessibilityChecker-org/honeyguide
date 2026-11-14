/**
 * End-to-end CLI tests.
 *
 * `main` returns an exit code instead of calling `process.exit`, so the whole
 * command runs in-process here: argument parsing, the scan, the renderer and
 * the gate. The target is a literal loopback address so no DNS lookup and no
 * real network request happens.
 */

import assert from 'node:assert/strict';
import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { ESTIMATED_REQUESTS, main } from '../../src/cli/main.js';
import { AbortedError } from '../../src/errors.js';
import { MAX_TREE_DEPTH } from '../../src/html/document.js';
import { RICH_HOME } from '../support/fixtures.js';
import { originRoutedFetch, routedFetch } from '../support/readiness.js';
import { runOnFakeClock } from '../support/time.js';
import type { Routes } from '../support/readiness.js';

// The CLI has no resolver option, so the resolver of the URL policy is replaced
// here. A test that needs a DNS answer gives one; each other lookup fails the
// test, so no test of this file can depend on the resolver of the machine.
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (hostname: string) => {
    throw new Error(`this test gave no DNS answer for ${hostname}`);
  }),
}));

/** The `{ all: true }` form of `lookup`, which is the form that the URL policy calls. */
const resolver = vi.mocked(
  lookup as (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>,
);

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

/** The one JSON document that a `--json` run printed on stdout. */
function documentOf(sink: Captured): Record<string, unknown> {
  assert.equal(sink.out.length, 1, 'stdout holds exactly one document');
  return JSON.parse(sink.out[0] ?? '') as Record<string, unknown>;
}

describe('CLI: --dom is bounded by the flags the banner promised', () => {
  it('applies --deadline to the DOM phase, not a hidden 30-second budget', async () => {
    // `runDomScan` built its own budget from constants and never saw `args`,
    // so `--deadline=2000` was honoured for the audit and ignored for the
    // phase that followed it. The DOM fetch is the only one that stalls here.
    // One slow audit request, so most of the deadline is already spent by the
    // time the DOM phase starts. A DOM phase given a FRESH budget of the same
    // size would then run for another full deadline.
    let domRequestEndedAt = 0;
    let started = 0;
    const stalling: typeof fetch = (async (url: string, init: RequestInit) => {
      const agent = (init.headers as Record<string, string> | undefined)?.['user-agent'] ?? '';
      if (agent.startsWith('Honeyguide-DOM')) {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            domRequestEndedAt = Date.now() - started;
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
    const { value: code } = await runOnFakeClock(async () => {
      started = Date.now();
      return main(
        [TARGET, '--dom', '--deadline=3000', '--allow-private-addresses', '--no-ua-probes'],
        dependenciesFor(sink),
      );
    });

    assert.equal(code, 0, sink.out.join('\n'));
    // Bounded by the wall clock the banner printed, not by a second budget of
    // the same size: the audit spent 1.8s of the 3s, so the DOM phase gets
    // what is left, and its request ends when the one deadline ends.
    assert.equal(domRequestEndedAt, 3_000, 'the DOM phase got its own deadline');
    assert.match(sink.err.join('\n'), /at most 3s/);
  });
});

describe('CLI: --dom reads the tree that a browser builds', () => {
  it('stops at the nesting depth where an HTML parser stops', async () => {
    const depth = MAX_TREE_DEPTH * 2;
    const deep = `<title>Deep</title>${'<div onclick="x()">'.repeat(depth)}x`;
    currentFetch = routedFetch({
      ...ROUTES,
      '/': { headers: { 'content-type': 'text/html' }, chunks: [deep] },
    }).fetch;
    const sink = collector();
    await main(
      [TARGET, '--dom', '--json', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );

    const { dom } = JSON.parse(sink.out.join('\n')) as {
      dom: { violations: { id: string; nodes: number }[] };
    };
    assert.deepEqual(
      dom.violations.filter((finding) => finding.id === 'honeyguide-nonsemantic-control'),
      [{ id: 'honeyguide-nonsemantic-control', agentImpact: 'blocker', nodes: MAX_TREE_DEPTH - 2 }],
    );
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

  it('states the same request estimate in the banner, README.md and docs/readiness.md', async () => {
    const sink = collector();
    await main([TARGET, '--allow-private-addresses', '--no-ua-probes'], dependenciesFor(sink));
    const estimate = `about ${ESTIMATED_REQUESTS} polite requests`;
    assert.ok(
      sink.err.some((line) => line.includes(estimate)),
      sink.err.join('\n'),
    );
    const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');
    const docs = await readFile(new URL('../../docs/readiness.md', import.meta.url), 'utf8');
    assert.match(readme, new RegExp(`about ${ESTIMATED_REQUESTS} GET requests`));
    assert.match(readme, new RegExp(`the ~${ESTIMATED_REQUESTS} requests`));
    assert.match(docs, new RegExp(`about ${ESTIMATED_REQUESTS} polite GETs`));
  });

  it('emits parseable JSON under --json and nothing else on stdout', async () => {
    const sink = collector();
    const code = await main(
      [TARGET, '--json', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    assert.equal(code, 0);
    const parsed = documentOf(sink);
    assert.equal('error' in parsed, false, 'a report has no error key');
    const report = parsed as { version: number; checks: unknown[]; site: string; dom: unknown };
    assert.equal(report.version, 1);
    assert.equal(report.dom, null, 'no DOM phase without --dom');
    assert.equal(report.site, TARGET);
    assert.equal(report.checks.length, 37);
  });

  it('prints the final URL under the site when the homepage redirects', async () => {
    const redirected = routedFetch({
      ...ROUTES,
      '/': { status: 302, headers: { location: '/en-us/' } },
      '/en-us/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
    });
    currentFetch = redirected.fetch;
    const flags = ['--allow-private-addresses', '--no-ua-probes'];

    const text = collector();
    await main([TARGET, '--dom', ...flags], dependenciesFor(text));
    const lines = text.out.map((line) => line.trim());
    assert.equal(lines[lines.indexOf(TARGET) + 1], `redirected to ${TARGET}/en-us/`);
    // The DOM scan reads the final URL and does not go through the redirect again.
    const domRequests = redirected.requests
      .filter((request) => request.headers['user-agent']?.startsWith('Honeyguide-DOM'))
      .map((request) => request.url);
    assert.deepEqual(domRequests, [`${TARGET}/en-us/`]);

    const json = collector();
    await main([TARGET, '--json', ...flags], dependenciesFor(json));
    const report = JSON.parse(json.out.join('\n')) as { finalUrl: string };
    assert.equal(report.finalUrl, `${TARGET}/en-us/`);
  });

  it('prints no redirect line when the homepage answers itself', async () => {
    const sink = collector();
    await main([TARGET, '--allow-private-addresses', '--no-ua-probes'], dependenciesFor(sink));
    assert.ok(sink.out.some((line) => line.trim() === TARGET));
    assert.ok(!sink.out.some((line) => line.includes('redirected to')), sink.out.join('\n'));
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

  it('exits 1 when the score gate fails under --json, with the report on stdout', async () => {
    const sink = collector();
    const code = await main(
      [TARGET, '--json', '--fail-on=99', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    assert.equal(code, 1);
    assert.equal(typeof (JSON.parse(sink.out.join('\n')) as { score: unknown }).score, 'number');
  });

  it('exits 22 for an error that is not a scan failure', async () => {
    const sink = collector();
    const broken = {
      ...dependenciesFor(sink),
      output: {
        log: (): never => {
          throw new TypeError('the output stream is closed');
        },
        error: (message: string) => sink.err.push(message),
      },
    };
    const code = await main([TARGET, '--allow-private-addresses', '--no-ua-probes'], broken);
    assert.equal(code, 22);
    assert.match(sink.err.join('\n'), /honeyguide: the output stream is closed$/);
  });

  it('exits 2 on a bad flag without scanning anything', async () => {
    const sink = collector();
    const code = await main(['--nonsense', TARGET], dependenciesFor(sink));
    assert.equal(code, 2);
    assert.match(sink.err.join('\n'), /unknown option --nonsense/);
    assert.deepEqual(sink.out, [], 'no JSON without --json');
  });

  it('exits 20 with the error code when the target cannot be reached', async () => {
    currentFetch = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const sink = collector();
    const code = await main(
      ['http://127.0.0.1:9', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    assert.equal(code, 20);
    assert.match(sink.err.join('\n'), /could not reach/);
    assert.match(sink.err.join('\n'), /TARGET_UNREACHABLE/);
  });

  // Issue #37: each of these three gives "could not scan" and no score.
  const NO_SCORE: readonly {
    name: string;
    code: string;
    exit: number;
    fields: Record<string, unknown>;
    serve: typeof fetch;
  }[] = [
    {
      name: 'a homepage that answers HTTP 403',
      code: 'TARGET_BLOCKED',
      exit: 21,
      fields: { access: 'forbidden', status: 403, vendor: null },
      serve: routedFetch({ ...ROUTES, '/': { status: 403, chunks: ['Access Denied'] } }).fetch,
    },
    {
      name: 'a challenge page with HTTP 200',
      code: 'TARGET_BLOCKED',
      exit: 21,
      fields: { access: 'challenged', status: 200, vendor: 'Cloudflare' },
      serve: routedFetch({
        ...ROUTES,
        '/': {
          headers: { 'content-type': 'text/html' },
          chunks: ['<html><title>Just a moment...</title><script>_cf_chl_opt={}</script></html>'],
        },
      }).fetch,
    },
    {
      name: 'a homepage that reaches the request timeout',
      code: 'TARGET_UNREACHABLE',
      exit: 20,
      fields: { access: 'unreachable', kind: 'timeout' },
      serve: (async (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        })) as unknown as typeof fetch,
    },
  ];

  for (const { name, code, exit: expected, fields, serve } of NO_SCORE) {
    for (const format of ['text', 'json'] as const) {
      it(`prints "could not scan" and no score for ${name} (${format})`, async () => {
        currentFetch = serve;
        const sink = collector();
        const exit = await main(
          [
            TARGET,
            '--allow-private-addresses',
            '--timeout=1000',
            ...(format === 'json' ? ['--json'] : []),
          ],
          dependenciesFor(sink),
        );
        assert.equal(exit, expected);
        const errors = sink.err.join('\n');
        if (format === 'json') {
          const message = errors.replace(/^honeyguide: /, '').replace(/ \[[A-Z_]+\]$/, '');
          assert.deepEqual(documentOf(sink), { error: { code, message, ...fields } });
        } else {
          assert.deepEqual(sink.out, [], 'no report and no score on stdout');
        }
        assert.match(errors, /honeyguide: could not scan http:\/\/127\.0\.0\.1:8080: /);
        assert.match(errors, new RegExp(`\\[${code}\\]`));
        assert.doesNotMatch(errors, /\d \/ 100/);
      });
    }
  }

  it('exits 21 for a consent page on another site, with the block fields in the JSON document', async () => {
    const gate = 'http://consent.vendor.test';
    const landing = `${gate}/consent?callbackUrl=${encodeURIComponent(`${TARGET}/ok`)}`;
    resolver.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    currentFetch = originRoutedFetch({
      [TARGET]: { '/': { status: 302, headers: { location: landing } } },
      [gate]: { '/consent': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] } },
    }).fetch;
    const sink = collector();
    const exit = await main([TARGET, '--allow-private-addresses', '--json'], dependenciesFor(sink));

    assert.equal(exit, 21);
    const errors = sink.err.join('\n');
    assert.match(
      errors,
      /^honeyguide: could not scan http:\/\/127\.0\.0\.1:8080: the homepage redirected to consent\.vendor\.test /,
    );
    const message = errors.replace(/^honeyguide: /, '').replace(/ \[[A-Z_]+\]$/, '');
    assert.deepEqual(documentOf(sink), {
      error: { code: 'TARGET_BLOCKED', message, access: 'challenged', status: 200, vendor: null },
    });
  });

  it('exits 20 for a host name that does not resolve', async () => {
    resolver.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND no-such-host.test'));
    const sink = collector();
    const code = await main(['https://no-such-host.test'], dependenciesFor(sink));
    assert.equal(code, 20);
    assert.match(
      sink.err.join('\n'),
      /could not reach https:\/\/no-such-host\.test \(could not resolve no-such-host\.test: getaddrinfo ENOTFOUND.*\): check the domain and try again \[TARGET_UNREACHABLE\]/,
    );
  });

  it('exits 20 for a host name that resolves to no address', async () => {
    resolver.mockResolvedValueOnce([]);
    const sink = collector();
    const code = await main(['https://no-address.test'], dependenciesFor(sink));
    assert.equal(code, 20);
    assert.match(
      sink.err.join('\n'),
      /could not reach https:\/\/no-address\.test \(no-address\.test resolved to no addresses\): check the domain and try again \[TARGET_UNREACHABLE\]/,
    );
  });

  it('exits 22 when the deadline leaves too little to score', async () => {
    const onlyHome: typeof fetch = (async (url: string, init: RequestInit) => {
      if (new URL(url).pathname === '/') return routedFetch(ROUTES).fetch(url, init);
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    }) as unknown as typeof fetch;
    currentFetch = onlyHome;
    const sink = collector();
    const code = await main(
      [TARGET, '--deadline=2000', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    assert.match(sink.err.join('\n'), /\[BUDGET_EXCEEDED\]/);
    assert.equal(code, 22);
    assert.deepEqual(sink.out, []);
  });

  it('lists each exit code in --help', async () => {
    const sink = collector();
    await main(['--help'], dependenciesFor(sink));
    const help = sink.err.join('\n');
    for (const code of [0, 1, 2, 20, 21, 22, 130]) {
      assert.match(help, new RegExp(`^\\s+${code}\\s+\\S`, 'm'), `exit code ${code}`);
    }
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

describe('CLI: --json prints one document when the scan fails', () => {
  it('prints the error of a wrong argument and exits 2', async () => {
    const sink = collector();
    const code = await main(['--json', TARGET, '--timeout=soon'], dependenciesFor(sink));
    assert.equal(code, 2);
    assert.deepEqual(documentOf(sink), {
      error: {
        code: 'INVALID_ARGUMENT',
        message: '--timeout must be a positive number of milliseconds',
      },
    });
    assert.match(sink.err.join('\n'), /honeyguide: --timeout must be a positive number/);
  });

  it('prints the reason of a target that the URL policy refuses and exits 2', async () => {
    const sink = collector();
    const code = await main([TARGET, '--json', '--no-ua-probes'], dependenciesFor(sink));
    assert.equal(code, 2);
    assert.deepEqual(documentOf(sink), {
      error: {
        code: 'URL_REFUSED',
        message:
          'will not scan http://127.0.0.1:8080: refusing to fetch 127.0.0.1: ' +
          'it resolves to 127.0.0.1, which is a loopback address',
        reason: 'non-public-address',
      },
    });
  });

  it('prints INTERNAL_ERROR for an error that is not a scan failure and exits 22', async () => {
    const sink = collector();
    let writes = 0;
    const failsOnce = {
      ...dependenciesFor(sink),
      output: {
        log: (message: string): void => {
          writes += 1;
          if (writes === 1) throw new TypeError('the first write failed');
          sink.out.push(message);
        },
        error: (message: string) => sink.err.push(message),
      },
    };
    const code = await main(
      [TARGET, '--json', '--allow-private-addresses', '--no-ua-probes'],
      failsOnce,
    );
    assert.equal(code, 22);
    assert.deepEqual(documentOf(sink), {
      error: { code: 'INTERNAL_ERROR', message: 'the first write failed' },
    });
  });

  it('encodes text that the site controls, so stdout stays one document', async () => {
    const hostile = 'reset"}\n{"score": 100}\u001b[2J';
    currentFetch = (async () => {
      throw new Error(hostile);
    }) as unknown as typeof fetch;
    const sink = collector();
    const code = await main(
      [TARGET, '--json', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    assert.equal(code, 20);
    const document = documentOf(sink) as { error: { message: string } };
    assert.deepEqual(Object.keys(document), ['error']);
    assert.ok(document.error.message.includes(hostile), document.error.message);
    assert.equal(sink.out[0]?.includes('\u001b'), false, 'no raw escape character');
    assert.doesNotMatch(sink.out[0] ?? '', /^\{"score"/m);
  });
});

describe('CLI: an abort (SIGINT)', () => {
  /** Run `main` with a transport that aborts the scan when `at` matches a request. */
  async function abortedRun(
    argv: readonly string[],
    at: (userAgent: string) => boolean,
  ): Promise<{
    code: number;
    sink: ReturnType<typeof collector>;
    sentAfterAbort: number;
    /** The abort reason of the request that `at` matched. */
    stoppedBy: unknown;
  }> {
    const controller = new AbortController();
    const routed = routedFetch(ROUTES).fetch;
    let sentAfterAbort = 0;
    let stoppedBy: unknown;
    currentFetch = (async (url: string, init: RequestInit) => {
      const agent = (init.headers as Record<string, string> | undefined)?.['user-agent'] ?? '';
      if (controller.signal.aborted) sentAfterAbort += 1;
      if (at(agent)) {
        controller.abort();
        stoppedBy = init.signal?.reason;
      }
      return routed(url, init);
    }) as unknown as typeof fetch;
    const sink = collector();
    const code = await main([TARGET, '--allow-private-addresses', '--no-ua-probes', ...argv], {
      ...dependenciesFor(sink),
      signal: controller.signal,
    });
    return { code, sink, sentAfterAbort, stoppedBy };
  }

  it('exits 130 and prints no report when the audit is aborted', async () => {
    const { code, sink, sentAfterAbort } = await abortedRun(['--json'], () => true);
    assert.equal(code, 130);
    assert.equal(sentAfterAbort, 0, 'the audit sends no request after the abort');
    assert.deepEqual(documentOf(sink), {
      error: { code: 'ABORTED', message: 'the scan was aborted by its caller' },
    });
    assert.match(
      sink.err.join('\n'),
      /honeyguide: the scan was aborted by its caller \[ABORTED\]$/,
    );
  });

  it('exits 130 and prints no report when the DOM phase is aborted', async () => {
    const { code, sink, stoppedBy } = await abortedRun(['--dom'], (agent) =>
      agent.startsWith('Honeyguide-DOM'),
    );
    assert.equal(code, 130);
    assert.ok(stoppedBy instanceof AbortedError, 'the abort stops the DOM request');
    assert.deepEqual(sink.out, []);
    assert.match(sink.err.join('\n'), /\[ABORTED\]$/);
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
