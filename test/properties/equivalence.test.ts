/**
 * Each change of algorithm that must keep the behaviour, compared with the implementation that it
 * replaced.
 *
 * `docs/testing.md` requires this comparison for such a change. Each case here keeps the earlier
 * implementation as a reference, which is the specification for the current code.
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
import { hasApiSurface } from '../../src/readiness/analysis/api-surface.js';
import { AWKWARD_CHARACTERS, assertSameBehaviour } from '../support/differential.js';
import { DOM_CORPUS } from '../support/dom-corpus.js';
import type { ScanContext } from '../../src/readiness/types.js';
import { partialResponse, partialContext } from '../support/readiness.js';

/** The pattern that `linkTargetMentionsApi` must agree with. */
const LINK_TARGET_REGEX = /\]\([^)\n]{0,2048}\bapi\b/i;

function contextFor(body: string): ScanContext {
  const response = partialResponse({
    ok: true,
    status: 200,
    body,
    headers: { text: (): string => 'text/plain' },
    failure: null,
  });
  const absent = partialResponse({
    ok: false,
    status: 404,
    body: '',
    headers: { text: (): string => '' },
    failure: null,
  });
  return partialContext({
    origin: 'https://sweep.example',
    openapi: null,
    text: '',
    document: { links: (): [] => [], inlineScriptBodies: (): [] => [], elements: (): [] => [] },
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
  });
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
      // A word boundary before `api`: `xapi` has none, so both implementations return false on such
      // a line and the test does not reach the limit.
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

    // The reference pattern has the same limit of 2,048 characters, so the two must agree on each
    // of these inputs.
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

/** The reference for `withinControl`: a walk of the ancestors with no memo. */
function withinControlBefore(node: Element): boolean {
  let current: Element | null = node.parentElement;
  while (current !== null) {
    if (isNativelyInteractive(current) || hasInteractiveRole(current)) return true;
    current = current.parentElement;
  }
  return false;
}

/** The pointer cursor from the computed style, with no helper. */
function pointerBefore(node: Element): boolean {
  return node.ownerDocument.defaultView?.getComputedStyle(node).cursor === 'pointer';
}

const INLINE_HIDDEN_BEFORE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|!|$)/i;

/** The reference for `visibleTextLength`: a copy of the body without the hidden parts. */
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
