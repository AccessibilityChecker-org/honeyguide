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
 * the specification the current code has to keep meeting.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { HtmlDocument } from '../../src/html/document.js';
import { tokenize } from '../../src/html/tokenizer.js';
import type { Token } from '../../src/html/tokenizer.js';
import { hasApiSurface } from '../../src/readiness/support.js';
import type { HttpResponse } from '../../src/net/http-client.js';
import type { ScanContext } from '../../src/readiness/types.js';
import { AWKWARD_CHARACTERS, assertSameBehaviour } from '../support/differential.js';

/** Markup fragments that exercise every branch of end-tag reading. */
const MARKUP: readonly string[] = [
  '<div>text</div>',
  '<div>text</div >',
  '<div>text</div/>',
  '<div>text</div foo="bar">',
  '<div>text</div',
  '<script>var a = 1;</script><p>after</p>',
  '<script>var a = 1;</SCRIPT><p>after</p>',
  '<script>var a = 1;</ScRiPt/><p>after</p>',
  '<script>var s = "</scriptx>";</script><p>after</p>',
  '<style>.a{}</style><p>after</p>',
  '<textarea>raw</textarea><p>after</p>',
  '<title>t</title><p>after</p>',
  '</>',
  '</ >',
  '<//>',
  '</div//>',
  '<p>a</p></p>',
  '<ul><li>one<li>two</ul>',
  '<a href="/x" title="a>b">link</a>',
  '<!-- </div> -->',
  '<![CDATA[ </div> ]]>',
  '<script></script>',
  '<script>',
  '</script>',
];

/**
 * `readEndTag` before `/` became a tag-name boundary.
 *
 * Reimplemented rather than imported, because the point is to compare against
 * code that no longer exists. The intended divergence — `</div/>` naming `div`
 * instead of `div/` — is stated as an exception rather than hidden by a
 * looser comparison.
 */
/**
 * HTML whitespace, which is not JavaScript's `\s`.
 *
 * The standard lists exactly these five; `\s` additionally matches U+FEFF and
 * the Unicode spaces. Using `\s` here made the `before` side disagree with the
 * tokenizer on `</div\uFEFF` — a divergence in the model, not in the code
 * under test, which is the trap of reimplementing anything.
 */
const HTML_WHITESPACE = /[\t\n\f\r ]/;

function endTagNamesTheOldWay(html: string): string[] {
  const names: string[] = [];
  let at = 0;
  while (at < html.length) {
    if (!html.startsWith('</', at)) {
      at += 1;
      continue;
    }
    let pos = at + 2;
    while (
      pos < html.length &&
      !HTML_WHITESPACE.test(html.charAt(pos)) &&
      html.charAt(pos) !== '>'
    ) {
      pos += 1;
    }
    const name = html.slice(at + 2, pos).toLowerCase();
    if (name !== '') names.push(name);
    // CONSUME the tag, as the tokenizer does: junk between the name and `>`
    // is skipped. Restarting the search one character on instead found a
    // second end tag inside the first, which is a bug in the model.
    const close = html.indexOf('>', pos);
    at = close === -1 ? html.length : close + 1;
  }
  return names;
}

/**
 * The end-tag names the REAL tokenizer produces.
 *
 * Reading them out of `tokenize` rather than reimplementing the new scan: a
 * differential whose two sides are both test-local copies cannot fail for any
 * change to `src/`, which is what the previous version of this file did — both
 * sides were reimplementations, so reintroducing the historical bug in the
 * tokenizer left this case green. One side has to reach production code or the
 * test is about the test.
 */
function endTagNamesFromTokenizer(html: string): string[] {
  return tokenize(html)
    .filter((token): token is Extract<Token, { kind: 'endTag' }> => token.kind === 'endTag')
    .map((token) => token.name);
}

function inputCorpus(): string[] {
  const inputs: string[] = [...MARKUP];
  for (const fragment of MARKUP) {
    for (const { char } of AWKWARD_CHARACTERS) {
      inputs.push(`${char}${fragment}`, `${fragment}${char}`, fragment.replace('text', char));
    }
    for (const other of MARKUP) inputs.push(`${fragment}${other}`);
  }
  return inputs;
}

describe('equivalence: readEndTag treating `/` as a name boundary', () => {
  it('changes only the names that contained a slash', () => {
    // A genuine pair: two different implementations, with the intended change
    // applied to the OLD one's output so that the two must then agree exactly.
    // Stating the transformation is the whole point — "they differ somewhere"
    // is not a specification, and a looser comparison would hide the case
    // where a name disappears entirely.
    const truncateAtSlash = (name: string): string =>
      name.includes('/') ? name.slice(0, name.indexOf('/')) : name;

    // Constructs the naive `before` scan knows nothing about are excluded,
    // because the comparison is about NAME parsing and nothing else: inside a
    // raw-text element or a comment the tokenizer correctly emits no end tag
    // at all, and a plain scan for `</` counts them. Those cases are pinned by
    // name in `test/unit/html.test.ts` and by the browser-parity sweep.
    const suppressesEndTags =
      /<(?:script|style|textarea|title|iframe|noembed|noframes|xmp|plaintext)\b|<!--|<!\[CDATA\[/i;
    const checked = assertSameBehaviour({
      what: 'end-tag names, after applying the intended truncation',
      inputs: inputCorpus().filter((html) => !suppressesEndTags.test(html)),
      before: (html: string) =>
        endTagNamesTheOldWay(html)
          .map(truncateAtSlash)
          .filter((name) => name !== ''),
      after: (html: string) => endTagNamesFromTokenizer(html),
    });
    assert.ok(checked > 300, `corpus is only ${checked} inputs`);
  });

  it('discards a nameless end tag instead of emitting it as text', () => {
    // Both implementations were wrong here, in different ways: the old one
    // emitted an end tag named `/`, the new one first emitted the markup as
    // TEXT, so `<//>` reached `document.text` and counted towards
    // `server-rendered-content`. A browser renders nothing for either form.
    for (const html of ['<//>', '</>', '</ >', '</ foo>']) {
      assert.equal(HtmlDocument.parse(html).text, '', html);
      assert.deepEqual(
        tokenize(html).map((token) => token.kind),
        [],
        html,
      );
    }
    // And it does not eat what follows.
    assert.equal(HtmlDocument.parse('<p>a</p><//><p>b</p>').text, 'a b');
  });

  // A third test stood here, named "keeps the tokenizer producing the same
  // token kinds", which passed `before` and `after` as the same expression and
  // so asserted `tokenize(x) === tokenize(x)` over five hundred inputs. It is
  // gone rather than repaired: a genuine differential would need the whole
  // previous tokenizer reimplemented, and the two tests above already pin what
  // changed — the names, and the discarding. What stops the next vacuous one
  // is `assertSameBehaviour`, which now refuses a pair whose two sides are the
  // same function or have identical source.
});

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
