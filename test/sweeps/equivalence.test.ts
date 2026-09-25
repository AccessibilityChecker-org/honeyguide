/**
 * The behaviour-preserving swaps, held against what they replaced.
 *
 * `docs/testing.md` calls this mandatory for algorithm swaps,
 * because it is the one check that would have caught all three shipped
 * regressions. The commit that wrote that sentence then shipped two swaps with
 * no differential test for either, and one of them was defective — a mandated
 * mechanism that exists and is wired to nothing is worth less than no
 * mechanism, because it also stops anyone looking.
 *
 * Each case here keeps the previous implementation verbatim. When a swap's
 * replaced version is eventually deleted from history, its case stays: it is
 * the specification the current code has to keep meeting. (The cases for the
 * hand-written tokenizer left with it: parse5 is the specification now, and
 * `browser-parity` holds it to a real browser parser.)
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { hasApiSurface } from '../../src/readiness/support.js';
import type { HttpResponse } from '../../src/net/http-client.js';
import type { ScanContext } from '../../src/readiness/types.js';

/** `linkTargetMentionsApi` before it was bounded. */
const LINK_TARGET_REGEX = /\]\([^)\n]{0,2048}\bapi\b/i;

function contextFor(body: string): ScanContext {
  const response = {
    ok: true,
    status: 200,
    body,
    headers: { text: (): string => 'text/plain' },
    failure: null,
  } as unknown as HttpResponse;
  const absent = {
    ok: false,
    status: 404,
    body: '',
    headers: { text: (): string => '' },
    failure: null,
  } as unknown as HttpResponse;
  return {
    origin: 'https://sweep.example',
    openapi: null,
    text: '',
    document: { links: (): [] => [] },
    resources: {
      llms: response,
      llmsFull: absent,
      agentsMd: absent,
      openapi: absent,
      openapiWellKnown: absent,
      apiCatalog: absent,
      oauthProtectedResource: absent,
      oauthAuthorizationServer: absent,
      mcpJson: absent,
      mcpCard: absent,
    },
  } as unknown as ScanContext;
}

describe('equivalence: the bounded link-target scan', () => {
  it('agrees with the regex it replaced on every realistic llms.txt line', () => {
    const lines = [
      '- [API reference](/docs/api): our REST API.',
      '- [Menu](/menu): what we bake.',
      '- [Docs](https://api.example.com/v1)',
      '- [Broken](/docs/api',
      '- [Empty]()',
      '- [Nested](a(b)api)',
      '- [Words](/rapid): not an api boundary',
      '- [Upper](/DOCS/API)',
      '](api',
      '](',
      'no links at all',
      '- [a](b) - [c](api)',
      '- [a](api) - [c](b)',
      // A boundary before `api`, or neither implementation can match and the
      // bound is never probed at all: `xapi` has no word boundary, so both
      // sides returned false on these lines whatever the bound did.
      `- [Past the bound](${'x'.repeat(3_000)}/api)`,
      `- [Just inside](${'x'.repeat(2_000)}/api)`,
      `- [Well inside](${'x'.repeat(100)}/api)`,
    ];

    const divergences: string[] = [];
    for (const line of lines) {
      const before = LINK_TARGET_REGEX.test(line);
      const after = hasApiSurface(contextFor(line));
      if (before !== after) {
        divergences.push(`${JSON.stringify(line)}: regex ${before}, scan ${after}`);
      }
    }

    // The one intended difference is the 2,048-character bound, which the old
    // regex also had -- so on these inputs there should be none at all.
    assert.deepEqual(
      divergences,
      [],
      `the bounded scan disagrees with the regex:\n  ${divergences.join('\n  ')}`,
    );
  });
});
