/**
 * A small, queryable document model built from the tokenizer's output.
 *
 * This is not a DOM: there is no layout, no CSS, no scripting, and no live
 * mutation. It is the smallest structure that lets the readiness checks ask
 * structural questions ("what is the text inside this link?", "is this
 * attribute inside a `<pre>` sample or in real markup?") without regular
 * expressions and without a parser dependency.
 *
 * Nesting is reconstructed with the HTML Standard's implied end-tag rules, so
 * the common real-world malformations (an unclosed `<p>`, `<li>` items that are
 * never closed, a stray `</span>`) produce the same shape a browser would build
 * rather than a broken tree.
 */

import { decodeEntities, tokenize } from './tokenizer.js';
import type { StartTagToken, Token } from './tokenizer.js';

/** Elements that never have children or an end tag. */
const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Opening one of these implicitly closes an open `<p>`. */
const CLOSES_PARAGRAPH: ReadonlySet<string> = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'details',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
]);

/**
 * Opening the key implicitly closes any of the listed elements still open.
 *
 * `a` is here because the standard closes an open anchor when another one
 * starts, and an unclosed `<a>` is one of the commonest real malformations.
 * Without it they NESTED, to `MAX_TREE_DEPTH`: two megabytes of them — inside
 * the scanner's own default byte cap — took 44 seconds and 2.5 GB, because
 * `links()` reads `element.text` for every anchor and each enclosing one
 * re-walks the whole tail. It was also measuring the wrong strings, since
 * every anchor but the innermost reported the rest of the page as its own
 * link text, and `link-text-quality` compares that text exactly.
 *
 * Headings are here for the same reason: `<h1>a<h1>b` nests identically and
 * `headings()` has the same per-element shape.
 */
const HEADING_TAGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];

const IMPLIED_END_TAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['a', new Set(['a'])],
  ...HEADING_TAGS.map((tag) => [tag, new Set(HEADING_TAGS)] as [string, ReadonlySet<string>]),
  ['li', new Set(['li'])],
  ['dt', new Set(['dt', 'dd'])],
  ['dd', new Set(['dt', 'dd'])],
  ['option', new Set(['option'])],
  ['optgroup', new Set(['option', 'optgroup'])],
  ['tr', new Set(['tr', 'td', 'th'])],
  ['td', new Set(['td', 'th'])],
  ['th', new Set(['td', 'th'])],
  ['thead', new Set(['tr', 'td', 'th', 'thead', 'tbody', 'tfoot'])],
  ['tbody', new Set(['tr', 'td', 'th', 'thead', 'tbody', 'tfoot'])],
  ['tfoot', new Set(['tr', 'td', 'th', 'thead', 'tbody', 'tfoot'])],
]);

/**
 * Elements whose text is markup, script or browser chrome, never page copy.
 *
 * `title` is here because it is chrome: a client-rendered shell was reported as
 * having "4 chars of visible text" and those four characters were its `<title>`.
 * `HtmlDocument.title` reads the element directly, so it still sees it.
 */
const NON_RENDERED: ReadonlySet<string> = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'title',
]);

/**
 * The two elements an inline `display: none` does NOT hide, for our purposes.
 *
 * `<body style="display:none">` and `<html style="display:none">` are the
 * anti-flicker pattern that a site's own JavaScript removes on load. Treating
 * them as hidden zeroed the whole page's text and reported a perfectly
 * server-rendered page as blank — and `visibleTextLength`, which clones
 * `<body>` and queries inside the clone, can never match its own root, so the
 * two gave different answers for the same page.
 */
const NEVER_MARKUP_HIDDEN: ReadonlySet<string> = new Set(['html', 'body']);

/**
 * Is this element hidden by something decidable from the markup alone?
 *
 * Only two cases, and both are unambiguous without a style engine: the `hidden`
 * attribute, and `display: none` or `visibility: hidden` written inline. Text
 * behind either renders for nobody, and counting it let a pure single-page-app
 * shell with a `<div hidden>` pass `server-rendered-content` — the heaviest
 * check in the table and one clause of the readable floor — and be reported as
 * `operable` over a note saying agents could use it today.
 *
 * Class-based hiding needs CSS and is out of scope; `aria-hidden` is not
 * either, since that hides from assistive technology while the text is still
 * rendered and still extractable.
 */
function isMarkupHidden(element: HtmlElement): boolean {
  if (NEVER_MARKUP_HIDDEN.has(element.tagName)) return false;
  if (element.hasAttr('hidden')) return true;
  const style = element.attr('style');
  if (style === undefined) return false;
  return INLINE_HIDDEN.test(style);
}

const INLINE_HIDDEN = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|!|$)/i;

/** Does this element's text belong in the page's rendered text? */
function rendersText(element: HtmlElement): boolean {
  return !NON_RENDERED.has(element.tagName) && !isMarkupHidden(element);
}

/**
 * Elements whose contents are script or style source, not text.
 *
 * The HTML Standard does NOT resolve character references inside these, so
 * neither do we: decoding here would rewrite script source and can turn valid
 * JSON-LD (`"&quot;hi&quot;"`) into invalid JSON.
 *
 * @see https://html.spec.whatwg.org/multipage/parsing.html#script-data-state
 */
const VERBATIM_TEXT: ReadonlySet<string> = new Set(['script', 'style']);

/**
 * How deep a reconstructed tree may go.
 *
 * Browsers cap nesting too; past this depth further elements attach to the
 * deepest allowed ancestor rather than growing the tree. Without a cap a
 * hand-written document of a few hundred kilobytes can exhaust the call stack
 * of anything that walks the result.
 */
export const MAX_TREE_DEPTH = 512;

/** Containers that display their contents as code samples rather than running them. */
export const CODE_CONTAINERS: ReadonlySet<string> = new Set([
  'pre',
  'code',
  'textarea',
  'template',
]);

export class HtmlElement {
  readonly tagName: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly parent: HtmlElement | null;
  readonly children: HtmlElement[] = [];
  /** Offset of this element's `<` in the source, for evidence strings. */
  readonly sourceStart: number;

  /** Text directly inside this element, in document order, before children are merged. */
  private readonly textRuns: { readonly order: number; readonly text: string }[] = [];
  private childOrder = 0;

  constructor(
    tagName: string,
    attributes: ReadonlyMap<string, string>,
    parent: HtmlElement | null,
    sourceStart: number,
  ) {
    this.tagName = tagName;
    this.attributes = attributes;
    this.parent = parent;
    this.sourceStart = sourceStart;
  }

  /** An attribute's value, or `undefined` when the attribute is absent. */
  attr(name: string): string | undefined {
    return this.attributes.get(name);
  }

  hasAttr(name: string): boolean {
    return this.attributes.has(name);
  }

  /** @internal */
  addChild(child: HtmlElement): void {
    this.children.push(child);
    this.childOrder += 1;
  }

  /** @internal */
  addText(text: string): void {
    this.textRuns.push({ order: this.childOrder, text });
  }

  /** True when this element or any ancestor has one of the given tag names. */
  isWithin(tagNames: ReadonlySet<string>): boolean {
    if (tagNames.has(this.tagName)) return true;
    let ancestor = this.parent;
    while (ancestor !== null) {
      if (tagNames.has(ancestor.tagName)) return true;
      ancestor = ancestor.parent;
    }
    return false;
  }

  /**
   * Every descendant element, depth first, not including this one.
   *
   * Iterative on purpose. A recursive walk of a deeply nested document
   * exhausts the call stack, and a scanner must not be crashable by the page
   * it is measuring.
   */
  *descendants(): Generator<HtmlElement> {
    const stack: HtmlElement[] = [];
    for (let index = this.children.length - 1; index >= 0; index -= 1) {
      const child = this.children[index];
      if (child !== undefined) stack.push(child);
    }
    while (stack.length > 0) {
      const node = stack.pop();
      if (node === undefined) break;
      yield node;
      for (let index = node.children.length - 1; index >= 0; index -= 1) {
        const child = node.children[index];
        if (child !== undefined) stack.push(child);
      }
    }
  }

  /**
   * Rendered text of this element and its descendants, entity-decoded and
   * whitespace-collapsed. Script, style, noscript and template contents are
   * excluded: they are not page copy.
   */
  get text(): string {
    return collapse(this.rawText());
  }

  /**
   * Raw (uncollapsed) text, used internally so nested collapsing happens once.
   *
   * Iterative, for the same reason as `descendants`. Text runs and child
   * elements are interleaved back into document order using an explicit stack.
   */
  private rawText(): string {
    const parts: string[] = [];
    const stack: { element: HtmlElement; childIndex: number; runIndex: number }[] = [
      { element: this, childIndex: 0, runIndex: 0 },
    ];

    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame === undefined) break;
      const run = frame.element.textRuns[frame.runIndex];
      if (run !== undefined && run.order <= frame.childIndex) {
        parts.push(run.text);
        frame.runIndex += 1;
        continue;
      }
      const child = frame.element.children[frame.childIndex];
      if (child === undefined) {
        stack.pop();
        continue;
      }
      frame.childIndex += 1;
      // Tested once, as the child is pushed. Testing the frame at the top of
      // the loop re-ran it once per child and once per text run, so the
      // inline-style regex turned `.text` into children x style-attribute
      // length on markup the scanner does not control.
      if (rendersText(child)) stack.push({ element: child, childIndex: 0, runIndex: 0 });
    }
    return parts.join(' ');
  }

  /** The verbatim contents of a raw-text element (`script`, `style`, ...). */
  get rawContents(): string {
    return this.textRuns.map((run) => run.text).join('');
  }
}

export interface Heading {
  readonly level: number;
  readonly text: string;
}

export interface Link {
  readonly href: string;
  readonly text: string;
  readonly element: HtmlElement;
}

export class HtmlDocument {
  /** The root of the reconstructed tree. Synthetic: real documents may lack `<html>`. */
  readonly root: HtmlElement;
  private readonly byTagName: ReadonlyMap<string, HtmlElement[]>;
  private cachedText: string | null = null;

  private constructor(root: HtmlElement, byTagName: Map<string, HtmlElement[]>) {
    this.root = root;
    this.byTagName = byTagName;
  }

  /**
   * Parse a document. Accepts any string, including truncated or malformed
   * markup, and never throws.
   */
  static parse(html: string): HtmlDocument {
    const source = typeof html === 'string' ? html : '';
    const root = new HtmlElement('#document', new Map(), null, 0);
    const byTagName = new Map<string, HtmlElement[]>();
    const openStack: HtmlElement[] = [root];

    for (const token of tokenize(source)) {
      applyToken(token, openStack, root, byTagName);
    }
    return new HtmlDocument(root, byTagName);
  }

  /** Every element with the given (lowercased) tag name, in document order. */
  elements(tagName: string): readonly HtmlElement[] {
    return this.byTagName.get(tagName) ?? [];
  }

  /** The first element with the given tag name, or `undefined`. */
  first(tagName: string): HtmlElement | undefined {
    return this.byTagName.get(tagName)?.[0];
  }

  has(tagName: string): boolean {
    return (this.byTagName.get(tagName)?.length ?? 0) > 0;
  }

  /** Every element in the document, in document order. */
  *allElements(): Generator<HtmlElement> {
    yield* this.root.descendants();
  }

  /**
   * The document's rendered text: entity-decoded, whitespace-collapsed, with
   * script, style, noscript and template contents removed.
   */
  get text(): string {
    this.cachedText ??= this.root.text;
    return this.cachedText;
  }

  get title(): string | undefined {
    const titleElement = this.first('title');
    return titleElement === undefined ? undefined : collapse(titleElement.rawContents);
  }

  /** The `lang` attribute on `<html>`, when present. */
  get lang(): string | undefined {
    return this.first('html')?.attr('lang');
  }

  headings(): Heading[] {
    const found: { element: HtmlElement; level: number }[] = [];
    for (let level = 1; level <= 6; level += 1) {
      for (const element of this.elements(`h${level}`)) found.push({ element, level });
    }
    found.sort((left, right) => left.element.sourceStart - right.element.sourceStart);
    return found.map(({ element, level }) => ({ level, text: element.text }));
  }

  /** Anchors that carry an href, with their link text already flattened. */
  links(): Link[] {
    const found: Link[] = [];
    for (const element of this.elements('a')) {
      const href = element.attr('href');
      if (href === undefined || href === '') continue;
      found.push({ href, text: element.text, element });
    }
    return found;
  }

  /** `<meta name="...">` content, matched case-insensitively on the name. */
  metaByName(name: string): string | undefined {
    return this.findMeta('name', name);
  }

  /** `<meta property="...">` content, for OpenGraph and friends. */
  metaByProperty(property: string): string | undefined {
    return this.findMeta('property', property);
  }

  private findMeta(attribute: 'name' | 'property', wanted: string): string | undefined {
    const target = wanted.toLowerCase();
    for (const element of this.elements('meta')) {
      if (element.attr(attribute)?.toLowerCase() === target) return element.attr('content');
    }
    return undefined;
  }

  /** `<link rel="...">` elements, matched case-insensitively. */
  linkRels(rel: string): HtmlElement[] {
    const target = rel.toLowerCase();
    return this.elements('link').filter((element) =>
      (element.attr('rel') ?? '').toLowerCase().split(/\s+/).includes(target),
    );
  }

  /** The verbatim bodies of every inline `<script>` (no `src`). */
  inlineScriptBodies(): string[] {
    return this.elements('script')
      .filter((element) => !element.hasAttr('src'))
      .map((element) => element.rawContents)
      .filter((body) => body.trim() !== '');
  }

  /** The bodies of `<script type="application/ld+json">` blocks. */
  jsonLdBlocks(): string[] {
    return this.elements('script')
      .filter((element) => (element.attr('type') ?? '').toLowerCase().includes('ld+json'))
      .map((element) => element.rawContents)
      .filter((body) => body.trim() !== '');
  }
}

function applyToken(
  token: Token,
  openStack: HtmlElement[],
  root: HtmlElement,
  byTagName: Map<string, HtmlElement[]>,
): void {
  const current = openStack[openStack.length - 1] ?? root;

  if (token.kind === 'text') {
    // Script and style contents are source, not prose: keep them verbatim.
    const verbatim = VERBATIM_TEXT.has(current.tagName);
    current.addText(verbatim ? token.text : decodeEntities(token.text));
    return;
  }
  if (token.kind === 'comment') return;

  if (token.kind === 'endTag') {
    closeElement(openStack, token.name);
    return;
  }

  openStartTag(token, openStack, root, byTagName);
}

function openStartTag(
  token: StartTagToken,
  openStack: HtmlElement[],
  root: HtmlElement,
  byTagName: Map<string, HtmlElement[]>,
): void {
  closeImplied(openStack, token.name);
  const parent = openStack[openStack.length - 1] ?? root;
  const attributes = new Map<string, string>();
  for (const attribute of token.attributes) {
    // First occurrence wins, matching the HTML Standard's duplicate-attribute rule.
    if (!attributes.has(attribute.name)) attributes.set(attribute.name, attribute.value);
  }
  const element = new HtmlElement(token.name, attributes, parent, token.start);
  parent.addChild(element);

  const existing = byTagName.get(token.name);
  if (existing === undefined) byTagName.set(token.name, [element]);
  else existing.push(element);

  // Past the depth cap the element is still recorded and findable, but it does
  // not become the new insertion point, so the tree stops getting deeper.
  const wouldNest = !token.selfClosing && !VOID_ELEMENTS.has(token.name);
  if (wouldNest && openStack.length < MAX_TREE_DEPTH) openStack.push(element);
}

/** Pop to the nearest matching open element. A stray end tag is ignored. */
function closeElement(openStack: HtmlElement[], tagName: string): void {
  for (let index = openStack.length - 1; index >= 1; index -= 1) {
    if (openStack[index]?.tagName === tagName) {
      openStack.length = index;
      return;
    }
  }
}

/**
 * Apply the implied end-tag rules for an element that is about to open.
 *
 * Unwinds THROUGH the element being closed, not just off the top of it. The
 * standard's in-body rules pop open elements until the implied one has been
 * popped, and stopping at the top left an inner element open: `<li><a>A<li>`
 * closed the first `li` but not the `a` inside it, so the second `li` was
 * built inside the first anchor and that anchor's text became "A B" where a
 * browser reads "A". `link-text-quality` compares link text exactly, so a
 * nested run stops matching anything it should.
 */
function closeImplied(openStack: HtmlElement[], opening: string): void {
  const closes = IMPLIED_END_TAGS.get(opening);
  const closesParagraph = CLOSES_PARAGRAPH.has(opening);

  // How deep the element to close sits, if it is open at all. Only elements
  // that may be closed implicitly are crossed on the way down, so an open
  // `<div>` still stops the unwind.
  let depth = -1;
  for (let index = openStack.length - 1; index > 0; index -= 1) {
    const candidate = openStack[index];
    if (candidate === undefined) break;
    const tag = candidate.tagName;
    if ((closesParagraph && tag === 'p') || closes?.has(tag) === true) {
      depth = index;
      break;
    }
    if (!IMPLICITLY_CLOSEABLE.has(tag)) break;
  }
  if (depth === -1) return;
  openStack.length = depth;
}

/**
 * Elements an implied end tag is allowed to close on its way to its target.
 *
 * Inline formatting elements and the anchors and phrasing containers that
 * commonly sit unclosed inside a list item or a table cell. Anything else —
 * a `<div>`, a nested `<ul>` — stops the unwind, because closing through it
 * would restructure markup a browser keeps.
 */
const IMPLICITLY_CLOSEABLE: ReadonlySet<string> = new Set([
  'a',
  'b',
  'i',
  'em',
  'strong',
  'span',
  'small',
  'code',
  'u',
  's',
  'abbr',
  'cite',
  'q',
  'sub',
  'sup',
  'mark',
  'time',
  'label',
  'font',
  'big',
  'strike',
  'tt',
  'nobr',
]);

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
