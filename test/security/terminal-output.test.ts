/**
 * Text from the scanned site must not reach the terminal as control bytes.
 *
 * A terminal reads ESC, CSI (also as the C1 character U+009B), OSC, a carriage
 * return and a backspace as commands: they move the cursor, erase lines, and
 * set the window title. A site can put them in each document that it serves.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { main } from '../../src/cli/main.js';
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

/** A site that sends `HOSTILE` in its markup, headers, well-known documents and MCP server. */
const HOSTILE_ROUTES: Routes = {
  ...GOOD_ROUTES,
  '/': {
    headers: { 'content-type': 'text/html', link: `</x>; rel="${HOSTILE.replace(/[\r\n]/g, '')}"` },
    chunks: [
      RICH_HOME.replace('<title>', `<title>${HOSTILE}`).replace(
        '<script',
        `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': HOSTILE })}</script><script`,
      ),
    ],
  },
  '/robots.txt': { chunks: [`User-agent: ${HOSTILE}\nAllow: /\n`] },
  '/.well-known/oauth-authorization-server': {
    chunks: [JSON.stringify({ issuer: TARGET, scopes_supported: [HOSTILE] })],
  },
  '/.well-known/ucp': { chunks: [JSON.stringify({ ucp: { version: HOSTILE }, services: {} })] },
  '/.well-known/mcp.json': { chunks: [JSON.stringify({ servers: [{ url: `${TARGET}/mcp` }] })] },
  '/mcp': (request: RequestFacts) => {
    const method = (JSON.parse(request.body ?? '{}') as { method?: string }).method;
    if (method === 'initialize') {
      return jsonRpc(request, {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: HOSTILE, version: '1.0' },
      });
    }
    if (method === 'tools/list') {
      return jsonRpc(request, {
        tools: [{ name: HOSTILE, description: HOSTILE, inputSchema: { type: 'object' } }],
      });
    }
    return { status: 202, chunks: [] };
  },
};

interface Run {
  readonly code: number;
  /** One entry for each line that the CLI wrote. */
  readonly out: readonly string[];
  readonly err: readonly string[];
}

async function run(argv: readonly string[], transport: typeof fetch, colour = false): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    output: { log: (line) => out.push(line), error: (line) => err.push(line) },
    colour,
    fetch: transport,
  });
  return { code, out, err };
}

/** The control bytes in the UTF-8 form of what the CLI wrote, apart from its own line ends. */
function controlBytes(lines: readonly string[]): string[] {
  const found: string[] = [];
  for (const line of lines) {
    const bytes = Buffer.from(line, 'utf8');
    bytes.forEach((byte, index) => {
      const c1 = bytes[index - 1] === 0xc2 && byte >= 0x80 && byte <= 0x9f;
      if (byte < 0x20 || byte === 0x7f || c1) found.push(`0x${byte.toString(16)} in ${line}`);
    });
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
    assert.ok(report.includes(`types: ${VISIBLE}, Organization`), 'the page markup');
    assert.ok(report.includes(`catalog:read, ${VISIBLE}`), 'the OAuth metadata');
    assert.ok(report.includes(`UCP ${VISIBLE}`), 'the commerce document');
    assert.ok(report.includes(`/mcp (${VISIBLE}).`), 'the name of the MCP server');
    assert.ok(report.includes(`1 tool(s) exposed: ${VISIBLE}`), 'the name of an MCP tool');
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
