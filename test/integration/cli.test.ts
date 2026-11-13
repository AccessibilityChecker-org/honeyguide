/**
 * End-to-end CLI tests.
 *
 * `main` returns an exit code instead of calling `process.exit`, so the whole
 * command runs in-process here: argument parsing, the scan, the renderer and
 * the gate. The target is a literal loopback address so no DNS lookup and no
 * real network request happens.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, it } from 'vitest';

import { ESTIMATED_REQUESTS, main } from '../../src/cli/main.js';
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
    const parsed: unknown = JSON.parse(sink.out.join('\n'));
    assert.equal(typeof parsed, 'object');
    const report = parsed as { version: number; checks: unknown[]; site: string };
    assert.equal(report.version, 1);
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
