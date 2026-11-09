/**
 * A small, queryable document model over parse5's tree.
 *
 * This is not a DOM: there is no layout, no CSS, no scripting, and no live
 * mutation. It is the smallest structure that lets the readiness checks ask
 * structural questions ("what is the text inside this link?", "is this
 * attribute inside a `<pre>` sample or in real markup?").
 *
 * Parsing is parse5's, the reference WHATWG HTML parser that jsdom is built
 * on. Honeyguide used to carry its own tolerant tokenizer and tree builder, and
 * it was the single largest source of defects in the codebase: quadratic
 * raw-text scanning, offsets shifted by a Turkish `İ`, `</script/>` left open,
 * `<//>` rendered as text, an entity table read through the prototype chain so
 * `&constructor;` became a function's source. Every one of those is a solved
 * problem in a spec-complete parser, and each fix produced a regression the
 * next review found. The tree is now built the way a browser builds it, and
 * this module only decides what to read out of it.
 */

import { parse } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

type ParsedNode = DefaultTreeAdapterMap['node'];
type ParsedElement = DefaultTreeAdapterMap['element'];
type ParsedText = DefaultTreeAdapterMap['textNode'];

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
 * server-rendered page as blank.
 */
const NEVER_MARKUP_HIDDEN: ReadonlySet<string> = new Set(['html', 'body']);

const INLINE_HIDDEN = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|!|$)/i;

/**
 * Is this element hidden by something decidable from the markup alone?
 *
 * Only two cases, and both are unambiguous without a style engine: the `hidden`
 * attribute, and `display: none` or `visibility: hidden` written inline. Text
 * behind either renders for nobody, and counting it let a pure single-page-app
 * shell with a `<div hidden>` pass `server-rendered-content`. Class-based
 * hiding needs CSS and is out of scope; `aria-hidden` is not either, since
 * that hides from assistive technology while the text is still extractable.
 */
function isMarkupHidden(element: HtmlElement): boolean {
  if (NEVER_MARKUP_HIDDEN.has(element.tagName)) return false;
  if (element.hasAttr('hidden')) return true;
  const style = element.attr('style');
  if (style === undefined) return false;
  return INLINE_HIDDEN.test(style);
}

/** Does this element's text belong in the page's rendered text? */
function rendersText(element: HtmlElement): boolean {
  return !NON_RENDERED.has(element.tagName) && !isMarkupHidden(element);
}

/** Elements shared across a site's pages, which say nothing about the page itself. */
const SITE_CHROME: ReadonlySet<string> = new Set(['header', 'nav', 'footer', 'aside']);
const SVG_ROOT: ReadonlySet<string> = new Set(['svg']);
const EMPTY_SET: ReadonlySet<string> = new Set();

/**
 * How deep a document may nest. Blink stops growing the tree at 512 and
 * attaches deeper elements to the deepest allowed ancestor; this does the same
 * to the SOURCE before parse5 sees it.
 */
export const MAX_TREE_DEPTH = 512;

/** Elements that never take an end tag, so they never add depth. */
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

/** Elements whose contents are text to the tokenizer, so tags inside them are not tags. */
const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'plaintext',
]);

/** A start tag that implicitly closes an open element of the listed names. */
const IMPLIED_CLOSE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['p', new Set(['p'])],
  ['li', new Set(['li'])],
  ['dt', new Set(['dt', 'dd'])],
  ['dd', new Set(['dt', 'dd'])],
  ['tr', new Set(['tr', 'td', 'th'])],
  ['td', new Set(['td', 'th'])],
  ['th', new Set(['td', 'th'])],
  ['option', new Set(['option'])],
  ['a', new Set(['a'])],
  ...['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map(
    (tag) => [tag, new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])] as [string, ReadonlySet<string>],
  ),
]);
/** Block starts that close an open `<p>`. */
const CLOSES_P: ReadonlySet<string> = new Set([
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
  'pre',
  'section',
  'table',
  'ul',
]);

const TAG_OPEN = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/g;

/**
 * Drop start tags that would nest deeper than a browser allows.
 *
 * parse5 implements the standard faithfully, and the standard's in-body mode
 * walks the stack of open elements on many start tags ("is there a `p` in
 * button scope?"). With no depth cap that is O(depth) per tag: half a megabyte
 * of nested `<div>`s took 46 seconds, synchronously, inside the scanner's own
 * default byte cap, where no deadline can fire. Browsers do not have this
 * problem because they stop at 512; so does this.
 *
 * This is a GUARD, not a parser: it tracks depth well enough to err only in the
 * direction of not truncating. Void elements, self-closing tags and raw-text
 * contents add no depth; a start tag that implicitly closes an open element
 * (`<li>` after `<li>`, a block after `<p>`) pops it, so a thousand unclosed
 * paragraphs is a thousand siblings, not a thousand levels. A real page never
 * comes near the cap; a hostile or generated one is cut at it, and what it
 * loses is the tail of one runaway subtree.
 */
export function capNestingDepth(source: string, cap = MAX_TREE_DEPTH): string {
  if (source.length < cap * 3) return source; // cannot hold `cap` nested tags
  const state: GuardState = {
    open: [],
    dropped: new Map(),
    out: [],
    emittedTo: 0,
    skipRawUntil: -1,
  };
  TAG_OPEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TAG_OPEN.exec(source)) !== null) {
    if (match.index < state.skipRawUntil) continue;
    const name = (match[2] ?? '').toLowerCase();
    const tagEnd = source.indexOf('>', match.index);
    const end = tagEnd === -1 ? source.length : tagEnd + 1;
    TAG_OPEN.lastIndex = end;
    const tag: TagSpan = { name, start: match.index, end };
    if (match[1] === '/') seeEndTag(state, source, tag);
    else seeStartTag(state, source, tag, cap);
  }
  if (state.emittedTo === 0) return source;
  state.out.push(source.slice(state.emittedTo));
  return state.out.join('');
}

interface GuardState {
  /** Names of the elements currently open, innermost last. */
  readonly open: string[];
  /** Start tags dropped at the cap, by name, whose end tags must be dropped too. */
  readonly dropped: Map<string, number>;
  readonly out: string[];
  emittedTo: number;
  skipRawUntil: number;
}

interface TagSpan {
  /** Lowercased tag name. */
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

function drop(state: GuardState, source: string, tag: TagSpan): void {
  state.out.push(source.slice(state.emittedTo, tag.start));
  state.emittedTo = tag.end;
}

function seeEndTag(state: GuardState, source: string, tag: TagSpan): void {
  const pending = state.dropped.get(tag.name) ?? 0;
  if (pending > 0) {
    state.dropped.set(tag.name, pending - 1);
    drop(state, source, tag);
    return;
  }
  const at = state.open.lastIndexOf(tag.name);
  if (at !== -1) state.open.length = at;
}

function seeStartTag(state: GuardState, source: string, tag: TagSpan, cap: number): void {
  const selfClosing = source.charCodeAt(tag.end - 2) === 47; // '/'
  if (VOID_ELEMENTS.has(tag.name) || selfClosing) return;
  if (RAW_TEXT_ELEMENTS.has(tag.name)) {
    const close = indexOfEndTag(source, tag.name, tag.end);
    state.skipRawUntil = close === -1 ? source.length : close;
    return;
  }
  closeImplied(state.open, tag.name);
  if (state.open.length >= cap) {
    state.dropped.set(tag.name, (state.dropped.get(tag.name) ?? 0) + 1);
    drop(state, source, tag);
    return;
  }
  state.open.push(tag.name);
}

/**
 * Unwind the open stack the way the standard's implied end tags do: to the
 * element being closed, crossing only the inline elements a browser closes on
 * the way. `<li><a>x<li>` closes both the anchor and the item; treating only
 * the top of the stack made that pair NEST, and two thousand of them hit the
 * cap on markup a browser lays out flat.
 */
function closeImplied(open: string[], starting: string): void {
  const closes = IMPLIED_CLOSE.get(starting);
  const closesParagraph = CLOSES_P.has(starting);
  for (let index = open.length - 1; index >= 0; index -= 1) {
    const tag = open[index];
    if (tag === undefined) break;
    if ((closesParagraph && tag === 'p') || closes?.has(tag) === true) {
      open.length = index;
      return;
    }
    if (!INLINE_CLOSEABLE.has(tag)) return;
  }
}

/** Inline elements an implied end tag may close on its way to its target. */
const INLINE_CLOSEABLE: ReadonlySet<string> = new Set([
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

/**
 * The next `</name` at or after `from`, compared without regard to case and
 * WITHOUT lowercasing the document: lowercasing per raw-text element was the
 * quadratic this file once had, and a lowered copy's offsets do not line up
 * with the original once a character changes length in lower case.
 */
function indexOfEndTag(source: string, lowerName: string, from: number): number {
  let at = from;
  for (;;) {
    at = source.indexOf('</', at);
    if (at === -1 || at + 2 + lowerName.length > source.length) return -1;
    let matches = true;
    for (let index = 0; index < lowerName.length; index += 1) {
      const code = source.charCodeAt(at + 2 + index) | 0x20; // ASCII case fold
      if (code !== lowerName.charCodeAt(index)) {
        matches = false;
        break;
      }
    }
    if (matches) return at;
    at += 2;
  }
}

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
  /** Position in document order, for sorting elements found by tag name. */
  readonly order: number;

  /** Text directly inside this element, in document order, before children are merged. */
  private readonly textRuns: { readonly order: number; readonly text: string }[] = [];
  private childOrder = 0;

  constructor(
    tagName: string,
    attributes: ReadonlyMap<string, string>,
    parent: HtmlElement | null,
    order: number,
  ) {
    this.tagName = tagName;
    this.attributes = attributes;
    this.parent = parent;
    this.order = order;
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
   * Iterative on purpose. parse5 does not cap nesting depth, and a recursive
   * walk of a deeply nested document exhausts the call stack: a scanner must
   * not be crashable by the page it is measuring.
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
   * Rendered text of this element and its descendants, whitespace-collapsed.
   * Script, style, noscript, template and hidden contents are excluded: they
   * are not page copy.
   */
  get text(): string {
    return collapse(this.rawText(EMPTY_SET));
  }

  /** Rendered text with whole subtrees left out, for reading a page without its chrome. */
  textWithout(excluded: ReadonlySet<string>): string {
    return this.rawText(excluded);
  }

  /** Raw (uncollapsed) text. Iterative, for the same reason as `descendants`. */
  private rawText(excluded: ReadonlySet<string>): string {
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
      // Tested once, as the child is pushed, not once per run at the top.
      if (rendersText(child) && !excluded.has(child.tagName)) {
        stack.push({ element: child, childIndex: 0, runIndex: 0 });
      }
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
  /** The root of the tree. Synthetic: it holds `<html>` and any stray siblings. */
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
    const source = capNestingDepth(typeof html === 'string' ? html : '');
    const root = new HtmlElement('#document', new Map(), null, 0);
    const byTagName = new Map<string, HtmlElement[]>();
    // `scriptingEnabled: false`: a fetch-based agent runs no JavaScript, so it
    // sees what a browser with scripting off sees -- `<noscript>` contents are
    // markup, not text. That is also what jsdom parses by default, which is
    // what the parity property test compares against.
    buildTree(parse(source, { scriptingEnabled: false }), root, byTagName);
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
   * The document's rendered text: whitespace-collapsed, with script, style,
   * noscript, template and hidden contents removed.
   */
  get text(): string {
    this.cachedText ??= this.root.text;
    return this.cachedText;
  }

  get title(): string | undefined {
    // An inline SVG icon's `<title>` is an accessible name, not the document's
    // title; a page with no document title was credited with "Search icon".
    const titleElement = this.elements('title').find((element) => !element.isWithin(SVG_ROOT));
    return titleElement === undefined ? undefined : collapse(titleElement.rawContents);
  }

  /**
   * The page's own copy: `<main>` when there is one, else the body without its
   * header, nav, footer and aside.
   *
   * Two pages are told apart by their text, and a long shared navigation menu
   * made every page on a site look like every other: about, contact and privacy
   * were reported missing because each was "the same page" as the homepage.
   */
  get mainText(): string {
    const main = this.first('main');
    if (main !== undefined) return main.text;
    const body = this.first('body') ?? this.root;
    // Chrome is excluded wherever it sits, not only as a direct child of
    // `<body>`: one wrapper `<div>` around the page -- the commonest layout
    // there is -- otherwise defeated the exclusion entirely. The walk is the
    // same one `text` uses, so script, style and hidden subtrees are excluded
    // here exactly as they are there.
    return collapse(body.textWithout(SITE_CHROME));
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
    found.sort((left, right) => left.element.order - right.element.order);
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

function isElement(node: ParsedNode): node is ParsedElement {
  return 'tagName' in node && typeof node.tagName === 'string';
}

function isText(node: ParsedNode): node is ParsedText {
  return node.nodeName === '#text';
}

/**
 * A template's children live on `content`, a fragment that is not part of the
 * document: a browser's `querySelectorAll` does not see them and they never
 * render. Walking them counted placeholder links inside templates as links.
 */
function childrenOf(node: ParsedElement): readonly ParsedNode[] {
  if (node.nodeName === 'template') return [];
  return node.childNodes;
}

/**
 * Copy parse5's tree into the model, iteratively.
 *
 * Elements are numbered as they are met, which is document order; that is all
 * `headings()` needs to interleave `h1`..`h6` correctly. parse5's tree
 * adapter leaves text nodes entity-decoded where the standard decodes them and
 * verbatim inside `script` and `style`, so nothing is re-decoded here.
 */
function buildTree(
  document: DefaultTreeAdapterMap['document'],
  root: HtmlElement,
  byTagName: Map<string, HtmlElement[]>,
): void {
  const stack: { parsed: ParsedNode; parent: HtmlElement }[] = [];
  for (let index = document.childNodes.length - 1; index >= 0; index -= 1) {
    const parsed = document.childNodes[index];
    if (parsed !== undefined) stack.push({ parsed, parent: root });
  }

  let order = 1;
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    const { parsed, parent } = frame;

    if (isText(parsed)) {
      parent.addText(parsed.value);
      continue;
    }
    if (!isElement(parsed)) continue; // comments, doctype

    const attributes = new Map<string, string>();
    for (const attribute of parsed.attrs) {
      // First occurrence wins, matching the HTML Standard's duplicate-attribute rule.
      if (!attributes.has(attribute.name)) attributes.set(attribute.name, attribute.value);
    }
    const element = new HtmlElement(parsed.tagName, attributes, parent, order);
    order += 1;
    parent.addChild(element);

    const existing = byTagName.get(parsed.tagName);
    if (existing === undefined) byTagName.set(parsed.tagName, [element]);
    else existing.push(element);

    const children = childrenOf(parsed);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child !== undefined) stack.push({ parsed: child, parent: element });
    }
  }
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
