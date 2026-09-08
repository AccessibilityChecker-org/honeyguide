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
import type { Token } from './tokenizer.js';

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

/** Opening the key implicitly closes any of the listed elements still open. */
const IMPLIED_END_TAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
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

/** Elements whose text is markup or script, never page copy. */
const NON_RENDERED: ReadonlySet<string> = new Set(['script', 'style', 'noscript', 'template']);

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

  /** Every descendant element, depth first, not including this one. */
  *descendants(): Generator<HtmlElement> {
    for (const child of this.children) {
      yield child;
      yield* child.descendants();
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

  /** Raw (uncollapsed) text, used internally so nested collapsing happens once. */
  private rawText(): string {
    if (NON_RENDERED.has(this.tagName)) return '';
    const parts: string[] = [];
    let childIndex = 0;
    let runIndex = 0;
    // Interleave text runs and children back into document order.
    while (childIndex < this.children.length || runIndex < this.textRuns.length) {
      const run = this.textRuns[runIndex];
      if (run !== undefined && run.order <= childIndex) {
        parts.push(run.text);
        runIndex += 1;
        continue;
      }
      const child = this.children[childIndex];
      if (child === undefined) break;
      parts.push(child.rawText());
      childIndex += 1;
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
    current.addText(decodeEntities(token.text));
    return;
  }
  if (token.kind === 'comment') return;

  if (token.kind === 'endTag') {
    closeElement(openStack, token.name);
    return;
  }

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

  if (!token.selfClosing && !VOID_ELEMENTS.has(token.name)) openStack.push(element);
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

/** Apply the implied end-tag rules for an element that is about to open. */
function closeImplied(openStack: HtmlElement[], opening: string): void {
  const closes = IMPLIED_END_TAGS.get(opening);
  while (openStack.length > 1) {
    const top = openStack[openStack.length - 1];
    if (top === undefined) return;
    const closesParagraph = top.tagName === 'p' && CLOSES_PARAGRAPH.has(opening);
    const closesSibling = closes?.has(top.tagName) === true;
    if (!closesParagraph && !closesSibling) return;
    openStack.pop();
  }
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
