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
import {
  accessibleName,
  closestTag,
  hasDescendant,
  hasInteractiveRole,
  isNativelyInteractive,
  looksClickableByCursor,
  visibleTextLength,
  withScanMemo,
  withinControl,
} from '../../src/dom-utils.js';
import { hasApiSurface } from '../../src/readiness/support.js';
import { AWKWARD_CHARACTERS, assertSameBehaviour } from '../support/differential.js';
import { DOM_CORPUS } from '../support/dom-corpus.js';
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

/** `withinControl` before it kept its answers for one scan. */
function withinControlBefore(node: Element): boolean {
  let current: Element | null = node.parentElement;
  while (current !== null) {
    if (isNativelyInteractive(current) || hasInteractiveRole(current)) return true;
    current = current.parentElement;
  }
  return false;
}

/** The test of `looksClickableByCursor` before it asked whether the page sets a cursor. */
function pointerBefore(node: Element): boolean {
  return node.ownerDocument.defaultView?.getComputedStyle(node).cursor === 'pointer';
}

const INLINE_HIDDEN_BEFORE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|!|$)/i;

/** `visibleTextLength` before it read the page in place. */
function visibleTextLengthBefore(doc: Document): number {
  const clone = doc.body.cloneNode(true) as Element;
  for (const stripped of clone.querySelectorAll('script, style, noscript, template, [hidden]')) {
    stripped.remove();
  }
  for (const styled of clone.querySelectorAll('[style]')) {
    if (INLINE_HIDDEN_BEFORE.test(styled.getAttribute('style') ?? '')) styled.remove();
  }
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim().length;
}

const CONTROL_SELECTOR = 'a[href], button, input, [role="button"]';

/** Each answer for each element of the page: outside a scan, or in one scan of the page. */
function answers(body: string, answer: (element: Element) => unknown, inScan: boolean): unknown[] {
  const dom = new JSDOM(`<!doctype html><html lang="en"><body>${body}</body></html>`, {
    pretendToBeVisual: true,
  });
  try {
    const doc = dom.window.document;
    const read = (): unknown[] => Array.from(doc.querySelectorAll('*'), answer);
    return inScan ? withScanMemo(doc, read) : read();
  } finally {
    dom.window.close();
  }
}

const TEXT_PAGES: readonly string[] = [
  '<p>kept</p><script>var s = "gone";</script><style>p { color: red }</style>',
  '<noscript>gone</noscript><template><p>gone</p></template><p>kept</p>',
  '<div hidden>gone <p>and gone</p></div> kept <textarea>kept too</textarea>',
  '<div style="DISPLAY : NONE">gone</div><div style="color: red; visibility:hidden">gone</div>',
  '<div style="display: none !important">gone</div><div style="display: block">kept</div>',
  '<svg><style>.a { fill: red }</style><text>kept</text><script>gone()</script></svg>',
  '<div style="display:none"><div style="display:block">gone with its parent</div></div>',
  '  spaced \n\t text  <b> in </b>  parts  ',
  '',
];

describe('equivalence: the answers that one scan keeps, against the plain DOM reads', () => {
  const pages = DOM_CORPUS.map((document) => document.body);

  it('finds the same enclosing control for every element', () => {
    assertSameBehaviour({
      what: 'withinControl',
      inputs: pages,
      before: (body: string) => answers(body, withinControlBefore, false),
      after: (body: string) => answers(body, withinControl, true),
    });
  });

  it('finds the same descendants for every element', () => {
    assertSameBehaviour({
      what: 'hasDescendant',
      inputs: pages,
      before: (body: string) =>
        answers(body, (element) => element.querySelector(CONTROL_SELECTOR) !== null, false),
      after: (body: string) =>
        answers(body, (element) => hasDescendant(element, CONTROL_SELECTOR), true),
    });
  });

  it('finds the same enclosing form and label for every element', () => {
    assertSameBehaviour({
      what: 'closestTag',
      inputs: pages,
      before: (body: string) =>
        answers(
          body,
          (element) => [element.closest('form')?.outerHTML, element.closest('label')?.outerHTML],
          false,
        ),
      after: (body: string) =>
        answers(
          body,
          (element) => [
            closestTag(element, 'form')?.outerHTML,
            closestTag(element, 'label')?.outerHTML,
          ],
          true,
        ),
    });
  });

  it('finds the same pointer cursors for every element', () => {
    assertSameBehaviour({
      what: 'looksClickableByCursor',
      inputs: pages,
      before: (body: string) => answers(body, pointerBefore, false),
      after: (body: string) =>
        answers(body, (element) => looksClickableByCursor(element) === true, true),
    });
  });

  it('gives the same answers outside a scan', () => {
    assertSameBehaviour({
      what: 'the helpers without a scan',
      inputs: pages,
      before: (body: string) =>
        answers(
          body,
          (element) => [
            withinControlBefore(element),
            element.querySelector(CONTROL_SELECTOR) !== null,
            element.closest('form')?.outerHTML,
            pointerBefore(element),
          ],
          false,
        ),
      after: (body: string) =>
        answers(
          body,
          (element) => [
            withinControl(element),
            hasDescendant(element, CONTROL_SELECTOR),
            closestTag(element, 'form')?.outerHTML,
            looksClickableByCursor(element) === true,
          ],
          false,
        ),
    });
  });
});

/** Read one page with `read`, in a document of its own. */
function onPage<Result>(body: string, read: (doc: Document) => Result): Result {
  const dom = new JSDOM(`<!doctype html><html lang="en"><body>${body}</body></html>`);
  try {
    return read(dom.window.document);
  } finally {
    dom.window.close();
  }
}

/** A script can put a node in a template element itself, outside the template content. */
function withTemplateText(doc: Document): Document {
  for (const template of doc.querySelectorAll('template')) template.append('put here by a script');
  return doc;
}

describe('equivalence: the visible text length, against the copy of the body it replaced', () => {
  it('counts the same characters on every page', () => {
    assertSameBehaviour({
      what: 'visibleTextLength',
      inputs: [
        ...DOM_CORPUS.map((document) => document.body),
        ...withAwkward(TEXT_CORPUS),
        ...TEXT_PAGES,
      ],
      before: (body: string) =>
        onPage(body, (doc) => visibleTextLengthBefore(withTemplateText(doc))),
      after: (body: string) => onPage(body, (doc) => visibleTextLength(withTemplateText(doc))),
    });
  });
});
