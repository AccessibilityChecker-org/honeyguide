/** A small document model over the parse5 tree: no layout, no CSS, no scripting, no mutation. */

import { parse, serialize } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

import { INLINE_HIDDEN, NEVER_HIDDEN_ROOTS } from '../markup-hidden.js';

type ParsedNode = DefaultTreeAdapterMap['node'];
type ParsedDocument = DefaultTreeAdapterMap['document'];
type ParsedParent = DefaultTreeAdapterMap['parentNode'];
type ParsedElement = DefaultTreeAdapterMap['element'];
type ParsedText = DefaultTreeAdapterMap['textNode'];

/** The elements whose text is not page text. `title` is browser chrome. */
const NON_RENDERED: ReadonlySet<string> = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'title',
]);

/** Does the markup alone hide this element? `aria-hidden` text does not count: a fetch reads it. */
function isMarkupHidden(element: HtmlElement): boolean {
  if (NEVER_HIDDEN_ROOTS.has(element.tagName)) return false;
  if (element.hasAttr('hidden')) return true;
  const style = element.attr('style');
  if (style === undefined) return false;
  return INLINE_HIDDEN.test(style);
}

function rendersText(element: HtmlElement): boolean {
  return !NON_RENDERED.has(element.tagName) && !isMarkupHidden(element);
}

/** The elements that the pages of a site share, which say nothing about one page. */
const SITE_CHROME: ReadonlySet<string> = new Set(['header', 'nav', 'footer', 'aside']);
const SVG_ROOT: ReadonlySet<string> = new Set(['svg']);
const EMPTY_SET: ReadonlySet<string> = new Set();

/** The maximum depth of an element, where `<html>` is at depth 1. Blink stops near this depth. */
export const MAX_TREE_DEPTH = 512;

/**
 * A fetch-based agent runs no JavaScript, so the content of `<noscript>` is markup. jsdom parses
 * the same way by default, and the parity property test compares with it.
 */
const WITHOUT_SCRIPTING = { scriptingEnabled: false } as const;

/** Limit the nesting of markup, by the depth in the parse5 tree, for a reader that has no limit. */
export function capNestingDepth(source: string, cap = MAX_TREE_DEPTH): string {
  const document = parse(source, WITHOUT_SCRIPTING);
  return limitDepth(document, cap) ? serialize(document, WITHOUT_SCRIPTING) : source;
}

/**
 * Remove each element below depth `cap`, keep its text, and say whether the tree changed. Blink
 * keeps such elements as siblings. In jsdom, each element below a deep ancestor adds cost.
 */
function limitDepth(document: ParsedDocument, cap: number): boolean {
  let changed = false;
  const stack: { holder: ParsedParent; childDepth: number }[] = [
    { holder: document, childDepth: 1 },
  ];
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    for (const child of frame.holder.childNodes) {
      if (!isElement(child)) continue;
      const holder = 'content' in child ? child.content : child;
      if (frame.childDepth < cap) {
        stack.push({ holder, childDepth: frame.childDepth + 1 });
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

/** The containers that show their contents as code samples. */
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
  readonly order: number;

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

  isWithin(tagNames: ReadonlySet<string>): boolean {
    if (tagNames.has(this.tagName)) return true;
    let ancestor = this.parent;
    while (ancestor !== null) {
      if (tagNames.has(ancestor.tagName)) return true;
      ancestor = ancestor.parent;
    }
    return false;
  }

  /** Each descendant element, depth first. Iterative: parse5 has no depth limit. */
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

  /** The rendered text of this element and its descendants, with collapsed whitespace. */
  get text(): string {
    return collapse(this.rawText(EMPTY_SET));
  }

  textWithout(excluded: ReadonlySet<string>): string {
    return this.rawText(excluded);
  }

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
      if (rendersText(child) && !excluded.has(child.tagName)) {
        stack.push({ element: child, childIndex: 0, runIndex: 0 });
      }
    }
    return parts.join(' ');
  }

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
  /** The root of the tree. Synthetic: it holds `<html>` and each stray sibling. */
  readonly root: HtmlElement;
  private readonly byTagName: ReadonlyMap<string, HtmlElement[]>;
  private cachedText: string | null = null;

  private constructor(root: HtmlElement, byTagName: Map<string, HtmlElement[]>) {
    this.root = root;
    this.byTagName = byTagName;
  }

  /** Parse a document. Accepts any string, also cut or malformed markup, and never throws. */
  static parse(html: string): HtmlDocument {
    const document = parse(typeof html === 'string' ? html : '', WITHOUT_SCRIPTING);
    limitDepth(document, MAX_TREE_DEPTH);
    const root = new HtmlElement('#document', new Map(), null, 0);
    const byTagName = new Map<string, HtmlElement[]>();
    buildTree(document, root, byTagName);
    return new HtmlDocument(root, byTagName);
  }

  elements(tagName: string): readonly HtmlElement[] {
    return this.byTagName.get(tagName) ?? [];
  }

  first(tagName: string): HtmlElement | undefined {
    return this.byTagName.get(tagName)?.[0];
  }

  has(tagName: string): boolean {
    return (this.byTagName.get(tagName)?.length ?? 0) > 0;
  }

  *allElements(): Generator<HtmlElement> {
    yield* this.root.descendants();
  }

  get text(): string {
    this.cachedText ??= this.root.text;
    return this.cachedText;
  }

  get title(): string | undefined {
    // The `<title>` of an inline SVG icon is not the title of the document.
    const titleElement = this.elements('title').find((element) => !element.isWithin(SVG_ROOT));
    return titleElement === undefined ? undefined : collapse(titleElement.rawContents);
  }

  /**
   * The text of the page itself: `<main>`, else the body without header, nav, footer and aside. A
   * long shared menu makes the pages of a site look alike.
   */
  get mainText(): string {
    const main = this.first('main');
    if (main !== undefined) return main.text;
    const body = this.first('body') ?? this.root;
    // The chrome is excluded at each depth: many pages have one wrapper `<div>` around the page.
    return collapse(body.textWithout(SITE_CHROME));
  }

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

  links(): Link[] {
    const found: Link[] = [];
    for (const element of this.elements('a')) {
      const href = element.attr('href');
      if (href === undefined || href === '') continue;
      found.push({ href, text: element.text, element });
    }
    return found;
  }

  metaByName(name: string): string | undefined {
    return this.findMeta('name', name);
  }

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

  linkRels(rel: string): HtmlElement[] {
    const target = rel.toLowerCase();
    return this.elements('link').filter((element) =>
      (element.attr('rel') ?? '').toLowerCase().split(/\s+/).includes(target),
    );
  }

  /** The exact body of each inline `<script>` (no `src`). */
  inlineScriptBodies(): string[] {
    return this.elements('script')
      .filter((element) => !element.hasAttr('src'))
      .map((element) => element.rawContents)
      .filter((body) => body.trim() !== '');
  }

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
 * The children of a template are on `content`, outside the document. A browser does not show them.
 */
function childrenOf(node: ParsedElement): readonly ParsedNode[] {
  if (node.nodeName === 'template') return [];
  return node.childNodes;
}

/** Copy the tree of parse5 into the model, iteratively. Elements get a number in document order. */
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
      // The first occurrence wins, as in the HTML Standard.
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
