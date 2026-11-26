/**
 * Linear cost for each function that reads a text body that the site controls.
 *
 * `regex-cost` finds regular expressions. A scan without a regular expression can also be
 * quadratic, in time and in allocation, and that test does not see it.
 *
 * So this test uses the input as its key: llms.txt, robots.txt, AGENTS.md and the well-known JSON
 * documents all come from the scanned site, with a cap of one megabyte. Each read of them must stay
 * cheap, whatever technique reads them.
 */

import { describe, it } from 'vitest';

import { isChallengePage } from '../../src/readiness/bot-protection.js';
import { checkReadiness } from '../../src/readiness/index.js';
import { discoverMcpEndpoints } from '../../src/readiness/mcp/discovery.js';
import { hasApiSurface } from '../../src/readiness/analysis/api-surface.js';
import { looksLikeText } from '../../src/readiness/analysis/responses.js';
import { parseRobots } from '../../src/readiness/analysis/robots.js';
import type { HttpResponse } from '../../src/net/http-client.js';
import type { ScanContext } from '../../src/readiness/scan-types.js';
import { fetchWith, stubResolver } from '../support/net.js';
import { assertLinearCost } from '../support/cost.js';
import { RICH_HOME } from '../support/fixtures.js';
import { partialResponse, partialContext } from '../support/readiness.js';

/** Matches the stress size of the regex property test; the real cap is a megabyte. */
const STRESS_CHARS = 50_000;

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

/** How many times `filler` goes into the large input. */
function repeatsOf(filler: string): number {
  return Math.max(1, Math.floor(STRESS_CHARS / filler.length));
}

function textResponse(body: string): HttpResponse {
  return partialResponse({
    ok: true,
    status: 200,
    body,
    headers: { text: (): string => 'text/plain' },
    failure: null,
  });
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
      'openapiYaml',
      'apiCatalog',
      'oauthProtectedResource',
      'oauthAuthorizationServer',
      'mcpJson',
      'mcpCard',
    ].map((key) => [key, response]),
  );
  return partialContext({
    origin: 'https://sweep.example',
    finalOrigin: 'https://sweep.example',
    openapi: null,
    text: '',
    document: { links: (): [] => [], inlineScriptBodies: (): [] => [], elements: (): [] => [] },
    resources,
    linkedApiDescriptions: [response],
  });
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
    it(reader.what, async () => {
      for (const filler of FILLERS) {
        await assertLinearCost(
          `${reader.what} on ${JSON.stringify(filler)} repeated`,
          repeatsOf(filler),
          (repeats) => filler.repeat(repeats),
          reader.read,
        );
      }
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
      const scanOf = (repeats: number): (() => Promise<unknown>) => {
        const hostile = filler.repeat(repeats);
        const fetchImpl = fetchWith(async (url: string) => {
          const path = new URL(url).pathname;
          if (path === '/') {
            return new Response(RICH_HOME, {
              status: 200,
              headers: { 'content-type': 'text/html' },
            });
          }
          return new Response(hostile, { status: 200, headers: { 'content-type': 'text/plain' } });
        });
        return async () =>
          checkReadiness('https://hostile.example', {
            fetch: fetchImpl,
            resolveDns: stubResolver({}),
            uaProbes: false,
          });
      };

      await assertLinearCost(
        `a scan of ${JSON.stringify(filler)} bodies`,
        repeatsOf(filler),
        scanOf,
        async (scan) => scan(),
      );
    });
  }
});
