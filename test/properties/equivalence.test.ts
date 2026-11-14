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
import { describe, it } from 'vitest';

import { JSDOM } from 'jsdom';
import { computeAccessibleName } from 'dom-accessibility-api';

import { HtmlDocument } from '../../src/html/document.js';
import { accessibleName } from '../../src/dom-utils.js';
import { hasApiSurface } from '../../src/readiness/support.js';
import { AWKWARD_CHARACTERS, assertSameBehaviour } from '../support/differential.js';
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
    document: { links: (): [] => [], inlineScriptBodies: (): [] => [] },
    resources: {
      llms: response,
      llmsFull: absent,
      agentsMd: absent,
      openapi: absent,
      openapiWellKnown: absent,
      swagger: absent,
      apiDocs: absent,
      openapiYaml: absent,
      apiCatalog: absent,
      oauthProtectedResource: absent,
      oauthAuthorizationServer: absent,
      mcpJson: absent,
      mcpCard: absent,
    },
    linkedApiDescriptions: [],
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

/**
 * A browser's reading of the same markup, on this module's terms: script,
 * style, noscript, template and title are not copy, and neither is anything
 * `hidden`. The reference side of the differential below.
 */
function browserText(html: string): string {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  try {
    const clone = dom.window.document.body.cloneNode(true) as Element;
    for (const gone of clone.querySelectorAll(
      'script, style, noscript, template, title, [hidden]',
    )) {
      gone.remove();
    }
    return (clone.textContent ?? '').replace(/\s+/g, '').trim();
  } finally {
    dom.window.close();
  }
}

function browserMainText(html: string): string {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  try {
    const clone = dom.window.document.body.cloneNode(true) as Element;
    for (const gone of clone.querySelectorAll(
      'script, style, noscript, template, title, [hidden], header, nav, footer, aside',
    )) {
      gone.remove();
    }
    const main = clone.querySelector('main');
    return ((main ?? clone).textContent ?? '').replace(/\s+/g, '').trim();
  } finally {
    dom.window.close();
  }
}

const TEXT_CORPUS = [
  '<p>Plain @ copy</p>',
  '<div class="wrap"><header><nav><a href="/a">Nav @</a></nav></header><p>Own @ copy</p><footer>F</footer></div>',
  '<main><h1>Title @</h1><p>Body</p></main><nav>N</nav>',
  '<script>var s = "@";</script><p>after @</p>',
  '<div hidden>gone @</div><p>kept @</p>',
  '<template><p>tpl @</p></template><p>real @</p>',
  '<ul><li>one @<li>two<li>three</ul>',
  '<a href="/1">One @<a href="/2">Two</a>',
  '<p>a &amp; b &lt;c&gt; @</p>',
  '<table><tr><td>cell @</td></tr></table>',
];

function withAwkward(templates: readonly string[]): string[] {
  const out: string[] = [];
  for (const template of templates) {
    out.push(template.replaceAll('@', 'x'));
    for (const { char } of AWKWARD_CHARACTERS) out.push(template.replaceAll('@', char));
  }
  return out;
}

describe('equivalence: what is read out of the tree, against a browser', () => {
  it('reads the same rendered text as jsdom', () => {
    const checked = assertSameBehaviour({
      what: 'rendered text',
      inputs: withAwkward(TEXT_CORPUS),
      before: (html: string) => browserText(html),
      after: (html: string) => HtmlDocument.parse(html).text.replace(/\s+/g, ''),
    });
    assert.ok(checked > 60);
  });

  it('reads the same main content as jsdom minus the chrome', () => {
    const checked = assertSameBehaviour({
      what: 'main text',
      inputs: withAwkward(TEXT_CORPUS),
      before: (html: string) => browserMainText(html),
      after: (html: string) => HtmlDocument.parse(html).mainText.replace(/\s+/g, ''),
    });
    assert.ok(checked > 60);
  });
});

describe('equivalence: accessible names, against the library for the elements it names', () => {
  it('agrees with computeAccessibleName on every control', () => {
    const controls = [
      '<button>Save @</button>',
      '<a href="/x">Read @ more</a>',
      '<button aria-label="Close @">x</button>',
      '<button aria-labelledby="l"></button><span id="l">Label @</span>',
      '<a href="/x"><img alt="Logo @"></a>',
      '<input type="submit" value="Go @">',
      '<div role="button">Role @</div>',
      '<button title="Tip @"></button>',
    ];
    const dom = new JSDOM('<!doctype html><body></body>');
    try {
      const doc = dom.window.document;
      const checked = assertSameBehaviour({
        what: 'accessible name',
        inputs: withAwkward(controls),
        before: (html: string) => {
          doc.body.innerHTML = html;
          const control = doc.body.firstElementChild;
          return control === null ? '' : computeAccessibleName(control).replace(/\s+/g, ' ').trim();
        },
        after: (html: string) => {
          doc.body.innerHTML = html;
          const control = doc.body.firstElementChild;
          return control === null ? '' : accessibleName(control);
        },
      });
      assert.ok(checked > 40);
    } finally {
      dom.window.close();
    }
  });
});
