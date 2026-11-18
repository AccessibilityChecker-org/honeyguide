/**
 * End-to-end CLI tests.
 *
 * `main` returns an exit code instead of calling `process.exit`, so the whole
 * command runs in-process here: argument parsing, the scan, the renderer and
 * the gate. The target is a literal loopback address so no DNS lookup and no
 * real network request happens.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer as createTcpServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { DomChildOverrides as DomChild } from '../../src/cli/dom-scan.js';
import { ESTIMATED_REQUESTS, main } from '../../src/cli/main.js';
import { AbortedError } from '../../src/errors.js';
import { MAX_TREE_DEPTH } from '../../src/html/document.js';
import { BUILT_DOM_CHILD } from '../support/dom-child.js';
import { RICH_HOME } from '../support/fixtures.js';
import { originRoutedFetch, routedFetch } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';
import { fetchWith } from '../support/net.js';

// The CLI has no resolver option, so this mock supplies the resolver of the URL policy. A test that
// needs a DNS answer gives one. Each other lookup fails the test, so no test of this file depends
// on the resolver of the machine.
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

// The tests inject the transport and do not change `globalThis`: the default transport of the CLI
// pins DNS answers and ignores the global fetch.
let currentFetch: typeof fetch;

beforeEach(() => {
  currentFetch = routedFetch(ROUTES).fetch;
});

afterEach(() => {
  currentFetch = routedFetch(ROUTES).fetch;
});

/** `main`'s dependencies for a test: captured output, no colour, the stub transport. */
function dependenciesFor(
  sink: ReturnType<typeof collector>,
  domChild: Omit<DomChild, 'url'> = {},
): {
  output: ReturnType<typeof collector>['output'];
  colour: boolean;
  fetch: typeof fetch;
  domChild: DomChild;
} {
  return {
    output: sink.output,
    colour: false,
    fetch: currentFetch,
    domChild: { url: BUILT_DOM_CHILD, ...domChild },
  };
}

/** The one JSON document that a `--json` run printed on stdout. */
function documentOf(sink: Captured): Record<string, unknown> {
  assert.equal(sink.out.length, 1, 'stdout holds exactly one document');
  return JSON.parse(sink.out[0] ?? '') as Record<string, unknown>;
}

const DOM_ARGS = [TARGET, '--dom', '--allow-private-addresses', '--no-ua-probes'];

/** A home page with this extra `<head>` and `<main>` content. */
function homeWith(head: string, main = ''): Routes[string] {
  const home = RICH_HOME.replace('<head>', `<head>${head}`).replace('<main>', `<main>${main}`);
  return { headers: { 'content-type': 'text/html' }, chunks: [home] };
}

function routesWith(head: string, main = '', sheets: Routes = {}): Routes {
  return { ...ROUTES, ...sheets, '/': homeWith(head, main) };
}

/** The `dom` part of the `--json` output for a home page with this `<head>` content. */
async function domSummaryFor(head: string, jsdom?: string): Promise<Record<string, unknown>> {
  currentFetch = routedFetch(routesWith(head)).fetch;
  const sink = collector();
  const code = await main(
    [...DOM_ARGS, '--json'],
    dependenciesFor(sink, jsdom === undefined ? {} : { jsdom }),
  );
  assert.equal(code, 0, sink.err.join('\n'));
  return (JSON.parse(sink.out.join('\n')) as { dom: Record<string, unknown> }).dom;
}

/** The stand-in for jsdom with this query. `jsdom-stand-in.mjs` lists each query. */
function jsdomStandIn(query: string): string {
  const module = new URL('../support/jsdom-stand-in.mjs', import.meta.url);
  module.search = query;
  return module.href;
}

/** A jsdom that reports this major version, as a package of that version does. */
const jsdomVersion = (major: number): string => jsdomStandIn(`major=${major}`);

/** A jsdom that never returns from the parse of a page. */
const ENDLESS_JSDOM = jsdomStandIn('endless');

const THREE_STYLE_SHEETS =
  '<link rel="stylesheet" href="/a.css"><link rel="preload stylesheet" href="/b.css">' +
  '<style>@import url("/c.css"); .menu { display: none }</style><link rel="icon" href="/i.png">';

describe('CLI: --dom says what it cannot measure without a browser', () => {
  it('counts the external style sheets that the scan did not read', async () => {
    // The site answers 404 for each sheet. A class that such a sheet hides
    // stays visible to the rules, so the output must name the gap.
    assert.equal((await domSummaryFor(THREE_STYLE_SHEETS))['unreadStyleSheets'], 3);
    assert.equal(
      (await domSummaryFor('<style>.menu { display: none }</style>'))['unreadStyleSheets'],
      0,
    );
  });

  it('prints the gap in the text report, and prints nothing when there is none', async () => {
    const report = async (head: string): Promise<string> => {
      currentFetch = routedFetch(routesWith(head)).fetch;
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
    // In jsdom 25, the scan reports 2,048 links of one real page that a browser hides.
    const dom = await domSummaryFor('', jsdomVersion(30));
    assert.deepEqual(Object.keys(dom), ['error']);
    assert.match(String(dom['error']), /jsdom 30 .*31 or later/);
  });

  it('gives findings from a jsdom after the first one with a cascade', async () => {
    const dom = await domSummaryFor('', jsdomVersion(32));
    assert.deepEqual(Object.keys(dom), [
      'violations',
      'incomplete',
      'readStyleSheets',
      'unreadStyleSheets',
      'requests',
      'hosts',
    ]);
  });

  it('runs the DOM rules only when the command has --dom', async () => {
    const sink = collector();
    await main(
      [TARGET, '--json', '--allow-private-addresses', '--no-ua-probes'],
      dependenciesFor(sink),
    );
    assert.equal((JSON.parse(sink.out.join('\n')) as { dom: unknown }).dom, null);
  });

  it('says that jsdom is missing when the package is not installed, and sends no request for it', async () => {
    const stub = routedFetch(ROUTES);
    currentFetch = stub.fetch;
    const sink = collector();
    await main(
      [...DOM_ARGS, '--json'],
      dependenciesFor(sink, { jsdom: 'honeyguide-test-package-that-is-not-installed' }),
    );
    const { dom } = JSON.parse(sink.out.join('\n')) as { dom: unknown };
    assert.deepEqual(dom, { error: 'jsdom not installed: run `npm i -D jsdom` to enable --dom' });
    assert.deepEqual(
      stub.requests.filter((request) => request.headers['user-agent'] === 'Honeyguide-DOM/1.0'),
      [],
    );
  });
});

describe('CLI: --dom shows the rules that threw an error', () => {
  /** A canvas whose `parentElement` throws, so `canvas-no-fallback` records two errors. */
  const HOSTILE = jsdomStandIn('throwing=canvas');
  const CANVASES = '<canvas></canvas><canvas></canvas>';

  async function outputOf(flags: readonly string[], content = CANVASES): Promise<string> {
    currentFetch = routedFetch(routesWith('', content)).fetch;
    const sink = collector();
    assert.equal(
      await main([...DOM_ARGS, ...flags], dependenciesFor(sink, { jsdom: HOSTILE })),
      0,
      sink.err.join('\n'),
    );
    return sink.out.join('\n');
  }

  it('gives the rule id and the count in the JSON output', async () => {
    const { dom } = JSON.parse(await outputOf(['--json'])) as { dom: Record<string, unknown> };
    assert.deepEqual(dom['errors'], [{ id: 'honeyguide-canvas-no-fallback', count: 2 }]);
  });

  it('gives the rule id and the count in the text output', async () => {
    const text = await outputOf([]);
    assert.match(
      text,
      /! honeyguide-canvas-no-fallback {2}2 node\(s\) not tested: the rule threw an error/,
    );
    assert.doesNotMatch(text, /no violations in server HTML/);
  });

  it('gives the rule id and the count in the Markdown output', async () => {
    assert.match(
      await outputOf(['--format=markdown']),
      /^- Rules with an error: 1, nodes: 2 \(`honeyguide-canvas-no-fallback`: 2\)$/m,
    );
  });

  it('gives the rule id and the count in a SARIF notification', async () => {
    const log = JSON.parse(await outputOf(['--sarif'])) as {
      runs: {
        invocations: {
          toolExecutionNotifications?: { level: string; message: { text: string } }[];
        }[];
      }[];
    };
    const notifications = log.runs[0]?.invocations[0]?.toolExecutionNotifications ?? [];
    assert.deepEqual(
      notifications.filter((notification) => notification.message.text.includes('threw')),
      [
        {
          level: 'warning',
          message: {
            text: 'honeyguide-canvas-no-fallback: 2 node(s) not tested: the rule threw an error',
          },
        },
      ],
    );
  });

  it('keeps each output the same when no rule threw', async () => {
    const { dom } = JSON.parse(await outputOf(['--json'], '')) as {
      dom: Record<string, unknown>;
    };
    assert.equal('errors' in dom, false);
    assert.doesNotMatch(await outputOf([], ''), /threw/);
    assert.doesNotMatch(await outputOf(['--format=markdown'], ''), /Rules with an error/);
    assert.doesNotMatch(await outputOf(['--sarif'], ''), /threw/);
  });
});

const CSS = { 'content-type': 'text/css' };
const VAGUE_LINK =
  '<a class="vague" href="/more">click here</a><div class="card">Trail boots</div>';

describe('CLI: --dom reads the external style sheets of the page', () => {
  /** Scan a home page with a vague link and a card, and give the `dom` result and the requests. */
  async function scanWithSheets(
    head: string,
    sheets: Routes,
    flags: readonly string[] = [],
  ): Promise<{ dom: Record<string, unknown>; text: string; sheetRequests: string[] }> {
    const stub = routedFetch(routesWith(head, VAGUE_LINK, sheets));
    currentFetch = stub.fetch;
    const json = collector();
    assert.equal(await main([...DOM_ARGS, '--json', ...flags], dependenciesFor(json)), 0);
    const sheetRequests = stub.requests
      .map((request) => request.url)
      .filter((url) => url.endsWith('.css'));
    const text = collector();
    assert.equal(await main([...DOM_ARGS, ...flags], dependenciesFor(text)), 0);
    return {
      dom: (JSON.parse(json.out.join('\n')) as { dom: Record<string, unknown> }).dom,
      text: text.out.join('\n'),
      sheetRequests,
    };
  }

  const nodes = (
    dom: Record<string, unknown>,
    kind: 'violations' | 'incomplete',
    id: string,
  ): number =>
    (dom[kind] as { id: string; nodes: number }[]).find((finding) => finding.id === id)?.nodes ?? 0;

  const TWO_SHEETS =
    '<link rel="stylesheet" href="/hide.css"><link rel="stylesheet" href="http://127.0.0.2:8080/cursor.css">';
  const SHEETS: Routes = {
    '/hide.css': { headers: CSS, chunks: ['.vague { display: none }'] },
    '/cursor.css': { headers: CSS, chunks: ['.card { cursor: pointer }'] },
  };

  it('gives the findings of the page with its sheets: a hidden link goes, a pointer cursor comes', async () => {
    const without = await scanWithSheets('', {});
    const withSheets = await scanWithSheets(TWO_SHEETS, SHEETS);
    assert.equal(nodes(without.dom, 'violations', 'honeyguide-ambiguous-control-name'), 1);
    assert.equal(nodes(withSheets.dom, 'violations', 'honeyguide-ambiguous-control-name'), 0);
    assert.equal(nodes(without.dom, 'incomplete', 'honeyguide-nonsemantic-control'), 0);
    assert.equal(nodes(withSheets.dom, 'incomplete', 'honeyguide-nonsemantic-control'), 1);
  });

  it('reports the sheets, the requests and the hosts of the DOM phase', async () => {
    const { dom, text } = await scanWithSheets(TWO_SHEETS, SHEETS);
    assert.deepEqual(
      [dom['readStyleSheets'], dom['unreadStyleSheets'], dom['requests'], dom['hosts']],
      [2, 0, 3, ['127.0.0.1:8080', '127.0.0.2:8080']],
    );
    assert.match(
      text,
      /2 external style sheets read\. 3 requests to 127\.0\.0\.1:8080, 127\.0\.0\.2:8080\./,
    );
    assert.doesNotMatch(text, /Not measured/);
  });

  it('reports one request to one host for a page with no sheet', async () => {
    const { dom, text } = await scanWithSheets('', {});
    assert.deepEqual(
      [dom['readStyleSheets'], dom['unreadStyleSheets'], dom['requests'], dom['hosts']],
      [0, 0, 1, ['127.0.0.1:8080']],
    );
    assert.match(text, /0 external style sheets read\. 1 request to 127\.0\.0\.1:8080\./);
  });

  it('sends no style sheet request with --no-style-sheets, and counts each sheet as unread', async () => {
    const { dom, text, sheetRequests } = await scanWithSheets(TWO_SHEETS, SHEETS, [
      '--no-style-sheets',
    ]);
    assert.deepEqual(sheetRequests, []);
    assert.deepEqual(
      [dom['readStyleSheets'], dom['unreadStyleSheets'], dom['requests'], dom['hosts']],
      [0, 2, 1, ['127.0.0.1:8080']],
    );
    assert.equal(nodes(dom, 'violations', 'honeyguide-ambiguous-control-name'), 1);
    assert.match(text, /the effect of 2 external style sheets\./);
  });

  it('resolves a relative sheet URL against the page that answered after a redirect', async () => {
    const stub = routedFetch({
      ...ROUTES,
      '/': { status: 302, headers: { location: '/en/' } },
      '/en/': homeWith('<link rel="stylesheet" href="hide.css">', VAGUE_LINK),
      '/en/hide.css': { headers: CSS, chunks: ['.vague { display: none }'] },
    });
    const sink = collector();
    assert.equal(
      await main([...DOM_ARGS, '--json'], { ...dependenciesFor(sink), fetch: stub.fetch }),
      0,
    );
    const dom = (JSON.parse(sink.out.join('\n')) as { dom: Record<string, unknown> }).dom;
    assert.deepEqual([dom['readStyleSheets'], dom['unreadStyleSheets']], [1, 0]);
  });

  it('follows a redirect of a sheet to an origin that a later sheet of the page names', async () => {
    const { dom } = await scanWithSheets(
      '<link rel="stylesheet" href="/moved.css"><link rel="stylesheet" href="http://127.0.0.2:8080/cursor.css">',
      {
        ...SHEETS,
        '/moved.css': { status: 302, headers: { location: 'http://127.0.0.2:8080/hide.css' } },
      },
    );
    assert.deepEqual([dom['readStyleSheets'], dom['unreadStyleSheets']], [2, 0]);
  });

  it('sends at most 124 requests in the DOM phase', async () => {
    // Each of 100 sheets needs two requests here, and the home page needs one.
    const names = Array.from({ length: 150 }, (_unused, index) => `/s${index}.css`);
    const redirects = Object.fromEntries(
      names.map((name) => [name, { status: 302, headers: { location: `/v2${name}` } }]),
    );
    const sheets = Object.fromEntries(
      names.map((name) => [`/v2${name}`, { headers: CSS, chunks: [''] }]),
    );
    const { dom } = await scanWithSheets(
      names.map((name) => `<link rel="stylesheet" href="${name}">`).join(''),
      { ...redirects, ...sheets },
    );
    assert.equal(dom['requests'], 124);
    assert.equal(dom['unreadStyleSheets'], 150 - (dom['readStyleSheets'] as number));
    assert.ok((dom['readStyleSheets'] as number) >= 23, 'each sheet that got two requests is read');
  });

  it('gives jsdom at most 8 MiB of sheets for one page', async () => {
    const threeMebibytes = `/*${'x'.repeat(3 * 1024 * 1024)}*/`;
    const names = ['/a.css', '/b.css', '/c.css', '/d.css'];
    const { dom } = await scanWithSheets(
      names.map((name) => `<link rel="stylesheet" href="${name}">`).join(''),
      Object.fromEntries(names.map((name) => [name, { headers: CSS, chunks: [threeMebibytes] }])),
    );
    assert.deepEqual([dom['readStyleSheets'], dom['unreadStyleSheets']], [2, 2]);
  });

  it('names the extra requests of --dom before the scan starts', async () => {
    const banner = async (flags: readonly string[]): Promise<string> => {
      const sink = collector();
      await main(
        [TARGET, '--allow-private-addresses', '--no-ua-probes', ...flags],
        dependenciesFor(sink),
      );
      return sink.err.join('\n');
    };
    assert.match(
      await banner(['--dom']),
      /plus the home page and at most 100 style sheets for --dom, at most 60s/,
    );
    assert.match(
      await banner(['--dom', '--no-style-sheets']),
      /plus the home page for --dom, at most 60s/,
    );
    assert.match(await banner([]), /plus redirect hops, at most 60s/);
    assert.equal(await banner(['--json', '--dom']), '');
  });
});

describe('CLI: --dom is bounded by the flags the banner promised', () => {
  it('applies --deadline to the DOM phase, not a hidden 30-second budget', async () => {
    // One slow audit request, so most of the deadline is spent when the DOM
    // phase starts. The request of the DOM phase for the page never answers.
    // A DOM phase with a deadline of its own waits for another 3,000 ms.
    const deadlineMs = 3_000;
    let domRequestStarted = 0;
    let domRequestWaited = 0;
    const stalling: typeof fetch = fetchWith(async (url: string, init) => {
      const agent = init.headers?.['user-agent'] ?? '';
      if (agent.startsWith('Honeyguide-DOM')) {
        domRequestStarted = Date.now();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            domRequestWaited = Date.now() - domRequestStarted;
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
    });

    currentFetch = stalling;
    const sink = collector();
    const commandStarted = Date.now();
    const code = await main(
      [
        TARGET,
        '--dom',
        '--json',
        `--deadline=${deadlineMs}`,
        '--allow-private-addresses',
        '--no-ua-probes',
      ],
      dependenciesFor(sink),
    );

    const { score, dom, coverage } = documentOf(sink) as {
      score: unknown;
      dom: Record<string, unknown>;
      coverage: { elapsedMs: number };
    };
    assert.equal(typeof score, 'number', 'the audit result stays');
    assert.equal(dom['stopped'], 'deadline', String(dom['error']));
    assert.equal(code, 22);
    // The comparison is with the other outcome, not with the speed of the
    // machine: the audit used 1,800 ms, so the request waits about 1,200 ms.
    // A slow machine lets the audit use all of the deadline, or all of it but a
    // moment. The DOM phase then sends no request. That is correct only when
    // the audit really left less than the DOM phase needs.
    if (domRequestStarted === 0) {
      const left = deadlineMs - coverage.elapsedMs;
      if (String(dom['error']).includes('the audit used the whole')) {
        assert.ok(left < 500, `the DOM phase skipped with ${left}ms of the deadline left`);
      } else {
        // The message names the --deadline value, so the time of the command is
        // the check. A DOM phase with a deadline of its own waits the full deadline
        // after the 1,800 ms audit, so the command then takes 4,800 ms or more.
        const took = Date.now() - commandStarted;
        assert.ok(took < deadlineMs + 1_500, `a ${deadlineMs}ms deadline took ${took}ms`);
      }
      return;
    }
    assert.ok(
      domRequestWaited < deadlineMs,
      `the DOM phase got a deadline of its own: its request waited ${domRequestWaited}ms`,
    );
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
      dom: { violations: { id: string; agentImpact: string; nodes: number }[] };
    };
    assert.deepEqual(
      dom.violations
        .filter((finding) => finding.id === 'honeyguide-nonsemantic-control')
        .map(({ id, agentImpact, nodes }) => ({ id, agentImpact, nodes })),
      [{ id: 'honeyguide-nonsemantic-control', agentImpact: 'blocker', nodes: MAX_TREE_DEPTH - 2 }],
    );
  });
});

describe('CLI: a page cannot make --dom run without end or use all memory', () => {
  interface Outcome {
    readonly code: number;
    readonly score: unknown;
    readonly dom: Record<string, unknown>;
    /** The lines that the command wrote to stderr. */
    readonly err: readonly string[];
  }

  async function outcomeOf(
    routes: Routes,
    domChild: Omit<DomChild, 'url'>,
    flags: readonly string[] = [],
    signal?: AbortSignal,
  ): Promise<Outcome> {
    currentFetch = routedFetch(routes).fetch;
    const sink = collector();
    const code = await main([...DOM_ARGS, '--json', ...flags], {
      ...dependenciesFor(sink, domChild),
      ...(signal === undefined ? {} : { signal }),
    });
    const report = JSON.parse(sink.out.join('\n')) as Pick<Outcome, 'score' | 'dom'>;
    return { code, score: report.score, dom: report.dom, err: sink.err };
  }

  /** The heap that the child process gets in these tests, so that no test needs gigabytes. */
  const SMALL_HEAP_MB = 64;

  // jsdom keeps the declarations of each rule for each element that the rule
  // matches. 4,000 rules for 1,000 elements need about 300 MB.
  const RULES_FOR_EACH_ELEMENT = `<style>${Array.from({ length: 4_000 }, (_unused, index) => `*{--v${index}:1}`).join('')}</style>`;
  const MANY_ELEMENTS = '<p><a href="/trail">Trail boots</a></p>'.repeat(500);

  // jsdom 31 parses `@import` rules in quadratic time: 40,000 take 4.5 seconds.
  const MANY_IMPORTS = `<style>${Array.from({ length: 80_000 }, (_unused, index) => `@import "/${index}.css";`).join('')}</style>`;

  it('stops the scan of a page that needs more memory than the limit, and keeps the audit result', async () => {
    const outcome = await outcomeOf(routesWith(RULES_FOR_EACH_ELEMENT, MANY_ELEMENTS), {
      maxHeapMb: SMALL_HEAP_MB,
    });
    assert.equal(outcome.code, 22);
    assert.equal(typeof outcome.score, 'number');
    assert.deepEqual(outcome.dom, {
      error: 'DOM scan stopped: the page was too large for the DOM scan',
      stopped: 'memory',
    });
    // V8 writes a report and a stack trace when it ends the child process.
    assert.deepEqual(outcome.err, []);
  });

  it('keeps the memory limit when NODE_OPTIONS gives a larger heap', async () => {
    const before = process.env['NODE_OPTIONS'];
    process.env['NODE_OPTIONS'] = '--max-old-space-size=4096';
    try {
      const { dom } = await outcomeOf(routesWith(RULES_FOR_EACH_ELEMENT, MANY_ELEMENTS), {
        maxHeapMb: SMALL_HEAP_MB,
      });
      assert.equal(dom['stopped'], 'memory');
    } finally {
      if (before === undefined) delete process.env['NODE_OPTIONS'];
      else process.env['NODE_OPTIONS'] = before;
    }
  });

  it('gives the exit code when the child process ends for another cause, and prints its stderr', async () => {
    // The text of V8 starts a line. A line of jsdom that contains it is no memory stop.
    const note = 'jsdom: FATAL ERROR: a page said out of memory';
    const outcome = await outcomeOf(ROUTES, { jsdom: jsdomStandIn(`stderr=${note}&exit=3`) });
    assert.equal(outcome.code, 0);
    assert.equal(typeof outcome.score, 'number');
    assert.deepEqual(outcome.dom, {
      error: 'DOM scan failed: the DOM process ended with exit code 3',
    });
    assert.deepEqual(outcome.err, [note]);
  });

  it('gives a failure when Node cannot start the child process, and keeps the audit result', async () => {
    const node = process.execPath;
    process.execPath = '/no/such/node';
    try {
      const outcome = await outcomeOf(ROUTES, {});
      assert.equal(outcome.code, 0);
      assert.equal(typeof outcome.score, 'number');
      assert.deepEqual(outcome.dom, { error: 'DOM scan failed: spawn /no/such/node ENOENT' });
    } finally {
      process.execPath = node;
    }
  });

  it('scans an ordinary page with the same small limit', async () => {
    const { dom, err } = await outcomeOf(routesWith('', MANY_ELEMENTS), {
      maxHeapMb: SMALL_HEAP_MB,
    });
    assert.equal(dom['error'], undefined);
    assert.deepEqual(dom['violations'], []);
    assert.deepEqual(err, []);
  });

  it('stops the parse of 80,000 @import rules at the deadline, and keeps the audit result', async () => {
    // On a busy machine the audit took more than 3 seconds, and the report had no score. The parse
    // of 80,000 rules takes longer than 8 seconds, so this deadline still stops it.
    const outcome = await outcomeOf(routesWith(MANY_IMPORTS), {}, ['--deadline=8000']);
    assert.equal(outcome.code, 22);
    assert.equal(typeof outcome.score, 'number');
    assert.equal(outcome.dom['stopped'], 'deadline');
  });

  it('stops a DOM phase that does not end at the deadline, and says so in both reports', async () => {
    const outcome = await outcomeOf(ROUTES, { jsdom: ENDLESS_JSDOM }, ['--deadline=2000']);
    assert.equal(outcome.code, 22);
    assert.equal(typeof outcome.score, 'number');
    assert.deepEqual(outcome.dom, {
      error: 'DOM scan stopped: the 2000ms deadline ended before the DOM scan',
      stopped: 'deadline',
    });

    currentFetch = routedFetch(ROUTES).fetch;
    const sink = collector();
    const code = await main(
      [...DOM_ARGS, '--deadline=2000'],
      dependenciesFor(sink, { jsdom: ENDLESS_JSDOM }),
    );
    assert.equal(code, 22);
    const text = sink.out.join('\n');
    assert.match(text, /\d+ \/ 100/);
    assert.match(text, /DOM scan stopped: the 2000ms deadline ended before the DOM scan/);
  });

  it('gives the HTTP status when the request of the DOM phase for the page fails', async () => {
    const routes: Routes = {
      ...ROUTES,
      '/': (request) =>
        request.headers['user-agent'] === 'Honeyguide-DOM/1.0'
          ? { status: 500, chunks: ['no'] }
          : { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
    };
    const { dom } = await outcomeOf(routes, {});
    assert.deepEqual(dom, { error: 'DOM scan skipped: HTTP 500' });
  });

  it('gives the deadline as the cause when the audit leaves no time for the DOM phase', async () => {
    // The audit ends after 700 of the 1,000 ms, and the DOM phase needs 500.
    const slow: Routes = {
      ...ROUTES,
      '/robots.txt': () => {
        const end = Date.now() + 700;
        while (Date.now() < end);
        return { chunks: ['User-agent: *\nAllow: /\n'] };
      },
    };
    const { dom } = await outcomeOf(slow, {}, ['--deadline=1000']);
    assert.deepEqual(dom, {
      error: 'DOM scan skipped: the audit used the whole 1000ms deadline',
      stopped: 'deadline',
    });
  });

  it('stops the child process when the caller cancels the command, and gives ABORTED with no report', async () => {
    const cancel = new AbortController();
    const routes: Routes = {
      ...ROUTES,
      '/': (request) => {
        // The request for the page of the DOM phase starts the wait. The
        // child process is in the endless parse, or goes there, when the wait ends.
        if (request.headers['user-agent'] === 'Honeyguide-DOM/1.0') {
          setTimeout(() => {
            cancel.abort();
          }, 300);
        }
        return { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] };
      },
    };
    currentFetch = routedFetch(routes).fetch;
    const sink = collector();
    const code = await main([...DOM_ARGS, '--json'], {
      ...dependenciesFor(sink, { jsdom: ENDLESS_JSDOM }),
      signal: cancel.signal,
    });
    assert.equal(code, 130);
    assert.deepEqual(documentOf(sink), {
      error: { code: 'ABORTED', message: 'the scan was aborted by its caller' },
    });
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

  it('states the same request estimate in the banner, README.md and the docs', async () => {
    const sink = collector();
    await main([TARGET, '--allow-private-addresses', '--no-ua-probes'], dependenciesFor(sink));
    const estimate = `about ${ESTIMATED_REQUESTS} requests`;
    assert.ok(
      sink.err.some((line) => line.includes(estimate)),
      sink.err.join('\n'),
    );
    const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');
    const docs = await readFile(new URL('../../docs/readiness.md', import.meta.url), 'utf8');
    assert.match(readme, new RegExp(`about ${ESTIMATED_REQUESTS} GET requests`));
    const requests = await readFile(new URL('../../docs/requests.md', import.meta.url), 'utf8');
    assert.match(requests, new RegExp(`about ${ESTIMATED_REQUESTS} GET requests`));
    assert.match(requests, new RegExp(`the ~${ESTIMATED_REQUESTS} requests`));
    assert.match(docs, new RegExp(`about ${ESTIMATED_REQUESTS} GET requests`));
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

  it('exits 2 for a target that is not a domain or URL, as --help says', async () => {
    const sink = collector();
    const code = await main(['exa mple.com'], dependenciesFor(sink));
    assert.equal(code, 2);
    assert.match(sink.err.join('\n'), /is not a domain or URL .*\[INVALID_ARGUMENT\]$/);
  });

  it('exits 20 with the error code when the target cannot be reached', async () => {
    currentFetch = fetchWith(async () => {
      throw new Error('ECONNREFUSED');
    });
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
      serve: fetchWith(
        async (_url: string, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          }),
      ),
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
    const onlyHome: typeof fetch = fetchWith(async (url: string, init) => {
      if (new URL(url).pathname === '/') return routedFetch(ROUTES).fetch(url, init);
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    });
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
    currentFetch = fetchWith(async () => {
      throw new Error(hostile);
    });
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
    currentFetch = fetchWith(async (url: string, init) => {
      const agent = init.headers?.['user-agent'] ?? '';
      if (controller.signal.aborted) sentAfterAbort += 1;
      if (at(agent)) {
        controller.abort();
        stoppedBy = init.signal?.reason;
      }
      return routed(url, init);
    });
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

describe('CLI: the command as the package ships it', () => {
  it('finds its own child process file and the installed jsdom, and ends after the DOM phase', async () => {
    const { createServer } = await import('node:http');
    const { execFile } = await import('node:child_process');
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(RICH_HOME);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    try {
      // A child process that the command does not stop keeps the command open. The
      // limit of 60 seconds then stops the process; the command needs about 1.
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          fileURLToPath(new URL('../../bin/honeyguide.js', import.meta.url)),
          `http://127.0.0.1:${address.port}`,
          '--dom',
          '--json',
          '--fail-on=0',
          '--allow-private-addresses',
          '--no-ua-probes',
        ],
        { timeout: 60_000 },
      );
      const { dom } = JSON.parse(stdout) as { dom: Record<string, unknown> };
      assert.equal(dom['error'], undefined);
      assert.equal(dom['requests'], 1);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});

describe('CLI: the child process of --dom', () => {
  it('ends when a signal kills the command, also in the middle of a parse', async () => {
    const { createServer } = await import('node:http');
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(RICH_HOME);
      // The child process is in the endless parse, or goes there, 300 ms
      // after the request for the page of the DOM phase.
      if (request.headers['user-agent'] === 'Honeyguide-DOM/1.0') {
        setTimeout(() => server.emit('in-parse'), 300);
      }
    });
    const inParse = once(server, 'in-parse');
    // The child process opens a connection to this server and sends its
    // process ID. The connection closes when the child process ends.
    const parses = createTcpServer();
    const portOf = async (listener: Server): Promise<number> => {
      await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
      const address = listener.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      return address.port;
    };
    const args = [
      `http://127.0.0.1:${await portOf(server)}`,
      '--dom',
      '--json',
      '--allow-private-addresses',
      '--no-ua-probes',
    ];
    const jsdom = jsdomStandIn(`endless&hold=${await portOf(parses)}`);
    const command = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { main } from ${JSON.stringify(new URL('../../dist/cli/main.js', import.meta.url).href)};
         await main(${JSON.stringify(args)}, { domChild: { jsdom: ${JSON.stringify(jsdom)} } });`,
      ],
      { stdio: 'ignore' },
    );
    let child: number | undefined;
    try {
      const [parse] = (await once(parses, 'connection')) as [Socket];
      // The end of the child process can reset the connection.
      parse.on('error', () => undefined);
      child = Number(String((await once(parse, 'data'))[0]));
      assert.notEqual(child, command.pid);
      await inParse;
      // The wait has a limit, so that a child process that stays alive fails
      // the test, and the `finally` block then ends it.
      const closed = new Promise<void>((resolve, reject) => {
        const limit = setTimeout(reject, 10_000, new Error('the child process did not end'));
        parse.once('close', () => {
          clearTimeout(limit);
          resolve();
        });
      });
      command.kill('SIGKILL');
      await closed;
      child = undefined;
    } finally {
      command.kill('SIGKILL');
      if (child !== undefined) process.kill(child, 'SIGKILL');
      parses.close();
      server.close();
    }
  });
});

describe('CLI: the default transport', () => {
  it('scans over the pinned transport when no fetch is injected', async () => {
    // Each other case injects a transport. This case lets `main` build its own.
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
