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

import { parse, serialize } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

type ParsedNode = DefaultTreeAdapterMap['node'];
type ParsedDocument = DefaultTreeAdapterMap['document'];
type ParsedParent = DefaultTreeAdapterMap['parentNode'];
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

/** How deep an element may sit, where `<html>` is at depth 1. Blink stops near this depth. */
export const MAX_TREE_DEPTH = 512;

/**
 * A fetch-based agent runs no JavaScript, so it sees what a browser with
 * scripting off sees: `<noscript>` contents are markup, not text. That is also
 * what jsdom parses by default, which is what the parity property test compares
 * against.
 */
const WITHOUT_SCRIPTING = { scriptingEnabled: false } as const;

/**
 * Limit the nesting of markup for a reader that has no limit of its own.
 *
 * The depth comes from the tree that parse5 builds, so this function and the
 * parser cannot disagree about a comment, an attribute value or an end tag
 * that HTML implies. Markup within the limit comes back unchanged. Deeper
 * markup comes back as the serialized tree after `limitDepth`.
 */
export function capNestingDepth(source: string, cap = MAX_TREE_DEPTH): string {
  const document = parse(source, WITHOUT_SCRIPTING);
  return limitDepth(document, cap) ? serialize(document, WITHOUT_SCRIPTING) : source;
}

/**
 * Remove each element below depth `cap`, and say whether the tree changed.
 *
 * A reader that walks the ancestors of each element costs elements x depth,
 * and parse5 has no depth limit: 100,000 nested tags made one such reader run
 * for 45 seconds. Blink keeps the deeper elements as siblings. This removes
 * them and keeps their text, because the cost in jsdom grows with each element
 * that stays below a deep ancestor.
 */
function limitDepth(document: ParsedDocument, cap: number): boolean {
  let changed = false;
  // `depth` is the depth of the children of `holder`.
  const stack: { holder: ParsedParent; depth: number }[] = [{ holder: document, depth: 1 }];
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    for (const child of frame.holder.childNodes) {
      if (!isElement(child)) continue;
      const holder = 'content' in child ? child.content : child;
      if (frame.depth < cap) {
        stack.push({ holder, depth: frame.depth + 1 });
      } else if (holder.childNodes.some(isElement)) {
        // A new node, because the serializer does not escape the text of a
        // parent such as `<xmp>`, and a text node knows its first parent.
        holder.childNodes = [{ nodeName: '#text', value: textBelow(holder), parentNode: holder }];
        changed = true;
      }
    }
  }
  return changed;
}

/** The text below `holder` in document order, without the text that is never page copy. */
function textBelow(holder: ParsedParent): string {
  let text = '';
  const pending = holder.childNodes.toReversed();
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (isText(node)) text += node.value;
    if (!isElement(node) || NON_RENDERED.has(node.tagName)) continue;
    // Not a spread: an element can have more children than a call takes arguments.
    for (const child of node.childNodes.toReversed()) pending.push(child);
  }
  return text;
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
    const document = parse(typeof html === 'string' ? html : '', WITHOUT_SCRIPTING);
    limitDepth(document, MAX_TREE_DEPTH);
    const root = new HtmlElement('#document', new Map(), null, 0);
    const byTagName = new Map<string, HtmlElement[]>();
    buildTree(document, root, byTagName);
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
  document: ParsedDocument,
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
