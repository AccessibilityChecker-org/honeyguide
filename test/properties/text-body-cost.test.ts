/**
 * Ceilings on everything that reads a site-controlled TEXT body.
 *
 * `regex-cost` finds regular expressions. That is the wrong key. When a ReDoS
 * in `/\]\([^)\n]{0,2048}\bapi\b/i` was fixed by replacing it with a
 * hand-rolled scan, the regex property test stopped watching the code the moment the
 * regex was deleted — and the scan that replaced it was quadratic in both time
 * and allocation, three times SLOWER on the very input that condemned the
 * regex. The remediation moved the code out of the property test's reach.
 *
 * So this property test keys on the input instead: llms.txt, robots.txt, AGENTS.md and
 * the well-known JSON documents are all fetched from the scanned site and all
 * capped at a megabyte. Whatever technique reads them, reading them has to stay
 * cheap, and a rewrite cannot escape a ceiling that is attached to the file.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { isChallengePage } from '../../src/readiness/bot-protection.js';
import { checkReadiness } from '../../src/readiness/index.js';
import { discoverMcpEndpoints } from '../../src/readiness/mcp-probe.js';
import {
  hasApiSurface,
  looksLikeText,
  parseRobots,
} from '../../src/readiness/support.js';
import type { HttpResponse } from '../../src/net/http-client.js';
import type { ScanContext } from '../../src/readiness/types.js';
import { stubResolver } from '../support/net.js';
import { RICH_HOME } from '../support/fixtures.js';

/** Matches the property tests' standard stress size; the real cap is a megabyte. */
const STRESS_CHARS = 150_000;
const CEILING_MS = 250;

/**
 * Fillers chosen from the syntax these files are parsed with, because the
 * expensive input is always the one that looks almost like the real thing.
 */
const FILLERS: readonly string[] = [
  '\n',
  '\r\n',
  ' ',
  '\t',
  '](',
  '](a',
  '#',
  '# ',
  '```',
  '~~~',
  '- [',
  'http://',
  'https://',
  'User-agent: ',
  'Disallow: ',
  'Sitemap: ',
  'Access denied | ',
  'api',
  ';',
  ':',
  '"',
  "'",
  '/*',
  '<!--',
  '<a href=',
  '{',
  '&',
  'a',
];

function filled(filler: string): string {
  return filler.repeat(Math.max(1, Math.floor(STRESS_CHARS / filler.length)));
}

function textResponse(body: string): HttpResponse {
  return {
    ok: true,
    status: 200,
    body,
    headers: { text: (): string => 'text/plain' },
    failure: null,
  } as unknown as HttpResponse;
}

function contextFor(body: string): ScanContext {
  const response = textResponse(body);
  const resources = Object.fromEntries(
    [
      'llms',
      'llmsFull',
      'agentsMd',
      'openapi',
      'openapiWellKnown',
      'swagger',
      'apiDocs',
      'apiCatalog',
      'oauthProtectedResource',
      'oauthAuthorizationServer',
      'mcpJson',
      'mcpCard',
    ].map((key) => [key, response]),
  );
  return {
    origin: 'https://sweep.example',
    finalOrigin: 'https://sweep.example',
    openapi: null,
    text: '',
    document: { links: (): [] => [], inlineScriptBodies: (): [] => [] },
    resources,
    linkedApiDescriptions: [response],
  } as unknown as ScanContext;
}

/** Every exported reader of a site-controlled text body. */
const READERS: readonly { readonly what: string; readonly read: (body: string) => unknown }[] = [
  { what: 'parseRobots', read: (body) => parseRobots(body, 'https://sweep.example') },
  {
    what: 'isRootDisallowed',
    read: (body) => parseRobots(body, 'https://sweep.example').isRootDisallowed('GPTBot'),
  },
  { what: 'isChallengePage', read: (body) => isChallengePage(body) },
  { what: 'looksLikeText', read: (body) => looksLikeText(textResponse(body)) },
  { what: 'hasApiSurface', read: (body) => hasApiSurface(contextFor(body)) },
  { what: 'discoverMcpEndpoints', read: (body) => discoverMcpEndpoints(contextFor(body)) },
];

describe('property: reading a site-controlled text body stays cheap', () => {
  for (const reader of READERS) {
    it(reader.what, () => {
      const slow: string[] = [];
      for (const filler of FILLERS) {
        const body = filled(filler);
        const started = process.hrtime.bigint();
        reader.read(body);
        const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
        if (elapsed > CEILING_MS) {
          slow.push(`${JSON.stringify(filler)} repeated: ${elapsed.toFixed(0)}ms`);
        }
      }
      assert.deepEqual(
        slow,
        [],
        `${reader.what} is super-linear on ${STRESS_CHARS} characters of:\n  ${slow.join('\n  ')}`,
      );
    });
  }
});

describe('property: a whole scan stays cheap when every text resource is hostile', () => {
  /**
   * The end-to-end form, which no per-function ceiling can stand in for: a
   * check may read a resource through several layers, and the cost that matters
   * is the one the caller waits for.
   */
  for (const filler of ['\n', '](', '# ', 'http://', '```', 'Access denied | ']) {
    it(`every well-known document is ${JSON.stringify(filler)} repeated`, async () => {
      const hostile = filled(filler);
      const fetchImpl = (async (url: string) => {
        const path = new URL(url).pathname;
        if (path === '/') {
          return new Response(RICH_HOME, {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response(hostile, { status: 200, headers: { 'content-type': 'text/plain' } });
      }) as unknown as typeof fetch;

      const started = Date.now();
      await checkReadiness('https://hostile.example', {
        fetch: fetchImpl,
        resolveDns: stubResolver({}),
        uaProbes: false,
      });
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 5_000, `a scan of ${JSON.stringify(filler)} bodies took ${elapsed}ms`);
    });
  }
});
