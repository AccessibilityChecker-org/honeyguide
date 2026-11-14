/**
 * Text from the scanned site must not reach the terminal as control bytes.
 *
 * A terminal reads ESC, CSI (also as the C1 character U+009B), OSC, a carriage
 * return and a backspace as commands: they move the cursor, erase lines, and
 * set the window title. A site can put them in each document that it serves.
 *
 * A bidirectional control character changes the order in which a terminal
 * shows text, so a person reads a name that differs from its bytes.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { main } from '../../src/cli/main.js';
import { BUILT_DOM_CHILD } from '../support/dom-child.js';
import { GOOD_ROUTES, RICH_HOME } from '../support/fixtures.js';
import type { StubResponseSpec } from '../support/net.js';
import { routedFetch } from '../support/readiness.js';
import type { RequestFacts, Routes } from '../support/readiness.js';

const TARGET = 'http://127.0.0.1:8080';
const ARGS = [TARGET, '--allow-private-addresses', '--no-ua-probes'];

/** OSC title, CR, C1 CSI erase, BS, DEL, a tab, a line break, and a colour code of the CLI. */
const HOSTILE = '\u001b]0;owned\u0007\r\u009b2J\b\u007f\t\n\u001b[32mfake';
/** `HOSTILE` as the text output prints it. */
const VISIBLE = '\\x1b]0;owned\\x07\\r\\x9b2J\\x08\\x7f\\t\\n\\x1b[32mfake';

const BIDI_CONTROLS = [
  '\u061c',
  '\u200e',
  '\u200f',
  '\u202a',
  '\u202b',
  '\u202c',
  '\u202d',
  '\u202e',
  '\u2066',
  '\u2067',
  '\u2068',
  '\u2069',
];
/** A word in Hebrew and a word in Arabic: right-to-left text with no control character. */
const RIGHT_TO_LEFT = '\u05e9\u05dc\u05d5\u05dd \u0645\u0631\u062d\u0628\u0627';
/** Each bidirectional control character, then right-to-left text. */
const BIDI = `a\u202ab\u202bc\u202cd\u202ee\u202df\u2066g\u2067h\u2068i\u2069j\u200ek\u200fl\u061cm ${RIGHT_TO_LEFT}`;
/** `BIDI` as the text output prints it. */
const BIDI_VISIBLE = `a\\u202ab\\u202bc\\u202cd\\u202ee\\u202df\\u2066g\\u2067h\\u2068i\\u2069j\\u200ek\\u200fl\\u061cm ${RIGHT_TO_LEFT}`;

const jsonRpc = (request: RequestFacts, result: unknown): StubResponseSpec => ({
  headers: { 'content-type': 'application/json', 'mcp-session-id': 'session' },
  chunks: [
    JSON.stringify({
      jsonrpc: '2.0',
      id: (JSON.parse(request.body ?? '{}') as { id?: number }).id,
      result,
    }),
  ],
});

/**
 * A site that sends `text` in its markup, headers, well-known documents and MCP server.
 * A header value holds no line break and no character above U+00FF.
 */
const siteThatSends = (text: string): Routes => ({
  ...GOOD_ROUTES,
  '/': {
    headers: {
      'content-type': 'text/html',
      link: `</x>; rel="${text.replace(/[\r\n\u0100-\uffff]/g, '')}"`,
    },
    chunks: [
      RICH_HOME.replace('<title>', `<title>${text}`).replace(
        '<script',
        `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': text })}</script><script`,
      ),
    ],
  },
  '/robots.txt': { chunks: [`User-agent: ${text}\nAllow: /\n`] },
  '/.well-known/oauth-authorization-server': {
    chunks: [JSON.stringify({ issuer: TARGET, scopes_supported: [text] })],
  },
  '/.well-known/ucp': { chunks: [JSON.stringify({ ucp: { version: text }, services: {} })] },
  '/.well-known/mcp.json': { chunks: [JSON.stringify({ servers: [{ url: `${TARGET}/mcp` }] })] },
  '/mcp': (request: RequestFacts) => {
    const method = (JSON.parse(request.body ?? '{}') as { method?: string }).method;
    if (method === 'initialize') {
      return jsonRpc(request, {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: text, version: '1.0' },
      });
    }
    if (method === 'tools/list') {
      return jsonRpc(request, {
        tools: [{ name: text, description: text, inputSchema: { type: 'object' } }],
      });
    }
    return { status: 202, chunks: [] };
  },
});

const HOSTILE_ROUTES = siteThatSends(HOSTILE);
const BIDI_ROUTES = siteThatSends(BIDI);

interface Run {
  readonly code: number;
  /** One entry for each line that the CLI wrote. */
  readonly out: readonly string[];
  readonly err: readonly string[];
}

async function run(
  argv: readonly string[],
  transport: typeof fetch,
  colour = false,
  jsdom?: string,
): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    output: { log: (line) => out.push(line), error: (line) => err.push(line) },
    colour,
    fetch: transport,
    domChild: { url: BUILT_DOM_CHILD, ...(jsdom === undefined ? {} : { jsdom }) },
  });
  return { code, out, err };
}

/**
 * The control bytes in the UTF-8 form of what the CLI wrote, apart from its own line ends.
 * A bidirectional control character counts as one entry.
 */
function controlBytes(lines: readonly string[]): string[] {
  const found: string[] = [];
  for (const line of lines) {
    const bytes = Buffer.from(line, 'utf8');
    bytes.forEach((byte, index) => {
      const c1 = bytes[index - 1] === 0xc2 && byte >= 0x80 && byte <= 0x9f;
      if (byte < 0x20 || byte === 0x7f || c1) found.push(`0x${byte.toString(16)} in ${line}`);
    });
    for (const char of BIDI_CONTROLS) {
      if (bytes.includes(Buffer.from(char, 'utf8'))) {
        found.push(`U+${char.charCodeAt(0).toString(16)} in ${line}`);
      }
    }
  }
  return found;
}

describe('terminal output: the text report', () => {
  it('prints the text of the site in a visible form, with no control byte', async () => {
    const { code, out, err } = await run([...ARGS, '--probe'], routedFetch(HOSTILE_ROUTES).fetch);
    assert.equal(code, 0);
    assert.deepEqual(controlBytes(out), []);
    assert.deepEqual(controlBytes(err), []);

    const report = out.join('\n');
    assert.ok(report.includes(`with the types ${VISIBLE}, Organization`), 'the page markup');
    assert.ok(report.includes(`catalog:read, ${VISIBLE}`), 'the OAuth metadata');
    assert.ok(report.includes(`UCP profile (version ${VISIBLE}`), 'the commerce document');
    assert.ok(report.includes(`/mcp (${VISIBLE}).`), 'the name of the MCP server');
    assert.ok(report.includes(`1 tool(s) exposed: ${VISIBLE}`), 'the name of an MCP tool');
  });

  it('prints each bidirectional control character in a visible form, and keeps right-to-left text', async () => {
    const { code, out, err } = await run([...ARGS, '--probe'], routedFetch(BIDI_ROUTES).fetch);
    assert.equal(code, 0);
    assert.deepEqual(controlBytes(out), []);
    assert.deepEqual(controlBytes(err), []);

    const report = out.join('\n');
    assert.ok(report.includes(`with the types ${BIDI_VISIBLE}, Organization`), 'the page markup');
    assert.ok(report.includes(`/mcp (${BIDI_VISIBLE}).`), 'the name of the MCP server');
    assert.ok(report.includes(`1 tool(s) exposed: ${BIDI_VISIBLE}`), 'the name of an MCP tool');
  });

  it('tells a backslash that the site sent from one that the CLI wrote', async () => {
    const spelled = String.raw`safe\x1b[2J`;
    const routes = siteThatSends(`${spelled} \u001b[2J`);
    const { out } = await run(ARGS, routedFetch(routes).fetch);
    const report = out.join('\n');
    assert.ok(
      report.includes(String.raw`with the types safe\\x1b[2J \x1b[2J, Organization`),
      report,
    );
  });

  it('keeps the colours of the CLI, and no other escape sequence', async () => {
    const { out } = await run(ARGS, routedFetch(HOSTILE_ROUTES).fetch, true);
    const report = out.join('\n');
    assert.ok(report.includes('\u001b[1m'), 'the CLI writes bold');
    assert.ok(report.includes(VISIBLE));
    const plain = ['0', '1', '2', '31', '32', '33', '36'].reduce(
      (text, code) => text.replaceAll(`\u001b[${code}m`, ''),
      report,
    );
    assert.deepEqual(controlBytes(plain.split('\n')), []);
    assert.equal(report.includes('\u001b[32mfake'), false, 'a colour code of the site stays text');
  });

  it('prints the failure of the DOM phase in a visible form', async () => {
    const routed = routedFetch(GOOD_ROUTES).fetch;
    const failsForDom = (async (url: string, init: RequestInit) => {
      const agent = (init.headers as Record<string, string>)['user-agent'] ?? '';
      if (agent.startsWith('Honeyguide-DOM')) throw new Error(`certificate of ${HOSTILE}`);
      return routed(url, init);
    }) as unknown as typeof fetch;
    const { out } = await run([...ARGS, '--dom'], failsForDom);
    assert.deepEqual(controlBytes(out), []);
    assert.ok(out.join('\n').includes(`certificate of ${VISIBLE}`), out.join('\n'));
  });

  it('prints what jsdom wrote to stderr in a visible form', async () => {
    // jsdom names text of the page in its messages, for example a style rule
    // that it cannot parse. The stand-in writes the text as jsdom does.
    const text = 'Could not parse CSS: \u001b]0;owned\u0007\u009b2J\u001b[32mfake';
    const module = new URL('../support/jsdom-stand-in.mjs', import.meta.url);
    module.searchParams.set('stderr', text);
    const { err } = await run(
      [...ARGS, '--dom', '--json'],
      routedFetch(GOOD_ROUTES).fetch,
      false,
      module.href,
    );
    assert.deepEqual(controlBytes(err), []);
    assert.deepEqual(err, ['Could not parse CSS: \\x1b]0;owned\\x07\\x9b2J\\x1b[32mfake']);
  });
});

describe('terminal output: the error line', () => {
  it('prints the cause of a failed request in a visible form', async () => {
    // A TLS failure names the certificate, which the site controls.
    const refuses = (async () => {
      throw new TypeError('fetch failed', { cause: new Error(`certificate of ${HOSTILE}`) });
    }) as unknown as typeof fetch;
    const { code, out, err } = await run(ARGS, refuses);
    assert.equal(code, 20);
    assert.deepEqual(out, []);
    assert.deepEqual(controlBytes(err), []);
    assert.ok(err.join('\n').includes(`certificate of ${VISIBLE}`), err.join('\n'));
  });

  it('prints each bidirectional control character of a cause in a visible form', async () => {
    const refuses = (async () => {
      throw new TypeError('fetch failed', { cause: new Error(`certificate of ${BIDI}`) });
    }) as unknown as typeof fetch;
    const { err } = await run(ARGS, refuses);
    assert.deepEqual(controlBytes(err), []);
    assert.ok(err.join('\n').includes(`certificate of ${BIDI_VISIBLE}`), err.join('\n'));
  });

  it('prints the target of the scan in a visible form', async () => {
    const { err } = await run([`${TARGET}/#${HOSTILE}`], routedFetch(GOOD_ROUTES).fetch);
    assert.deepEqual(controlBytes(err), []);
    assert.ok(err[0]?.includes(`scanning ${TARGET}/#${VISIBLE}:`), err[0]);
  });

  it('prints a wrong argument in a visible form', async () => {
    const { code, err } = await run([TARGET, `--${HOSTILE}`], routedFetch(GOOD_ROUTES).fetch);
    assert.equal(code, 2);
    assert.deepEqual(controlBytes(err), []);
    assert.ok(err.join('\n').includes(`unknown option --${VISIBLE}`), err.join('\n'));
  });

  it('prints the usage text of an unknown option on lines of its own', async () => {
    const { code, err } = await run([TARGET, '--nonsense'], routedFetch(GOOD_ROUTES).fetch);
    assert.equal(code, 2);
    assert.deepEqual(err.slice(0, 3), [
      'honeyguide: unknown option --nonsense.',
      '',
      'usage: honeyguide <domain-or-url> [options]',
    ]);
    assert.ok(err.includes('exit codes:'), err.join('\n'));
    assert.deepEqual(controlBytes(err), []);
  });
});

describe('terminal output: --json', () => {
  it('prints a report with no control byte, and a parser reads the same text', async () => {
    const { code, out } = await run([...ARGS, '--json'], routedFetch(HOSTILE_ROUTES).fetch);
    assert.equal(code, 0);
    assert.deepEqual(controlBytes(out.join('\n').split('\n')), []);

    const report = JSON.parse(out.join('\n')) as { checks: { id: string; evidence: string }[] };
    const jsonLd = report.checks.find((check) => check.id === 'json-ld');
    assert.ok(jsonLd?.evidence.includes(HOSTILE), jsonLd?.evidence);
  });

  it('escapes each bidirectional control character, and keeps right-to-left text as it is', async () => {
    const { out } = await run([...ARGS, '--json'], routedFetch(BIDI_ROUTES).fetch);
    const text = out.join('\n');
    assert.deepEqual(controlBytes(text.split('\n')), []);
    assert.ok(text.includes('\\u202ee'), 'a `\\u` escape');
    assert.ok(text.includes(` ${RIGHT_TO_LEFT}`), 'the letters are not escaped');

    const report = JSON.parse(text) as { checks: { id: string; evidence: string }[] };
    const jsonLd = report.checks.find((check) => check.id === 'json-ld');
    assert.ok(jsonLd?.evidence.includes(BIDI), jsonLd?.evidence);
  });

  it('prints an error document with no control byte, and a parser reads the same text', async () => {
    const refuses = (async () => {
      throw new Error(HOSTILE);
    }) as unknown as typeof fetch;
    const { code, out } = await run([...ARGS, '--json'], refuses);
    assert.equal(code, 20);
    assert.deepEqual(controlBytes(out.join('\n').split('\n')), []);

    const document = JSON.parse(out.join('\n')) as { error: { message: string } };
    assert.ok(document.error.message.includes(HOSTILE), document.error.message);
  });
});
