/**
 * DOM helpers for the element-level rules, for a browser and for jsdom, which has no layout.
 *
 * `document.body` and `ownerDocument` can be null in a document that Honeyguide did not build. So
 * the runtime guards stay, and .oxlintrc.json turns off the lint rule that calls them redundant
 * here.
 */

import { computeAccessibleName, isSubtreeInaccessible } from 'dom-accessibility-api';

import { INLINE_HIDDEN, NEVER_HIDDEN_ROOTS } from './markup-hidden.js';

const NATIVE_INTERACTIVE: ReadonlySet<string> = new Set([
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'option',
  'label',
]);

const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'combobox',
  'slider',
  'spinbutton',
  'textbox',
  'searchbox',
  'treeitem',
]);

export function tagName(node: Element): string {
  return (node.tagName || '').toLowerCase();
}

/** An attribute value, or the empty string. */
export function attribute(node: Element, name: string): string {
  return node.getAttribute(name) ?? '';
}

export function isNativelyInteractive(node: Element): boolean {
  const name = tagName(node);
  if (name === 'a') return node.hasAttribute('href');
  if (name === 'input') return (attribute(node, 'type') || 'text').toLowerCase() !== 'hidden';
  return NATIVE_INTERACTIVE.has(name);
}

export function explicitRole(node: Element): string {
  return attribute(node, 'role').trim().toLowerCase();
}

export function hasInteractiveRole(node: Element): boolean {
  return INTERACTIVE_ROLES.has(explicitRole(node));
}

export function isFocusable(node: Element): boolean {
  if (isNativelyInteractive(node)) return true;
  const tabIndex = node.getAttribute('tabindex');
  if (tabIndex === null) return false;
  const parsed = Number.parseInt(tabIndex, 10);
  return Number.isFinite(parsed) && parsed >= 0;
}

/** The scan that runs now, or `null`. A memo lives for one scan: a page can change after it. */
let currentScan: { readonly root: ParentNode } | null = null;

/** Run one scan of `root` with memos for the helpers below. `work` must not change the DOM. */
export function withScanMemo<Result>(root: ParentNode, work: () => Result): Result {
  const outer = currentScan;
  currentScan = { root };
  try {
    return work();
  } finally {
    currentScan = outer;
  }
}

/** A memo that `create` makes once for each scan. The returned function gives `null` after it. */
export function perScan<Memo extends object>(create: () => Memo): () => Memo | null {
  const memos = new WeakMap<object, Memo>();
  return (): Memo | null => {
    if (currentScan === null) return null;
    let memo = memos.get(currentScan);
    if (memo === undefined) {
      memo = create();
      memos.set(currentScan, memo);
    }
    return memo;
  };
}

type NearestMemo = WeakMap<Element, Element | null>;

/** The nearest element for which `test` holds, with a memo of each element that the walk passed. */
function nearest(
  start: Element | null,
  memo: NearestMemo,
  test: (element: Element) => boolean,
): Element | null {
  const passed: Element[] = [];
  let found: Element | null = null;
  for (let current = start; current !== null; current = current.parentElement) {
    const known = memo.get(current);
    if (known !== undefined) {
      found = known;
      break;
    }
    passed.push(current);
    if (test(current)) {
      found = current;
      break;
    }
  }
  for (const element of passed) memo.set(element, found);
  return found;
}

/** True when an ancestor is a control, so the rule does not report the node twice. */
export function withinControl(node: Element): boolean {
  const control = nearest(
    node.parentElement,
    enclosingControls() ?? new WeakMap(),
    (element) => isNativelyInteractive(element) || hasInteractiveRole(element),
  );
  return control !== null;
}

const enclosingControls = perScan((): NearestMemo => new WeakMap());

/** The same answer as `node.closest(tag)`, with a memo. */
export function closestTag(node: Element, tag: string): Element | null {
  const byTag = enclosingTags();
  if (byTag === null) return node.closest(tag);
  let memo = byTag.get(tag);
  if (memo === undefined) {
    memo = new WeakMap();
    byTag.set(tag, memo);
  }
  return nearest(node, memo, (element) => element.localName === tag);
}

const enclosingTags = perScan(() => new Map<string, NearestMemo>());

/** The same answer as `node.querySelector(selector) !== null`, with a memo during a scan. */
export function hasDescendant(node: Element, selector: string): boolean {
  const bySelector = holders();
  if (currentScan === null || bySelector === null) return node.querySelector(selector) !== null;
  let found = bySelector.get(selector);
  if (found === undefined) {
    found = new WeakSet();
    for (const match of currentScan.root.querySelectorAll(selector)) {
      for (let up = match.parentElement; up !== null && !found.has(up); up = up.parentElement) {
        found.add(up);
      }
    }
    bySelector.set(selector, found);
  }
  return found.has(node);
}

const holders = perScan(() => new Map<string, WeakSet<Element>>());

/**
 * The accessible name of the element, from dom-accessibility-api. One extension: a container
 * without a role (a `<div onclick>`) gets its collapsed text content as its name.
 */
export function accessibleName(node: Element): string {
  const isControl = isNativelyInteractive(node) || hasInteractiveRole(node);
  // For a container without a role, the full computation reads the style of each descendant and
  // returns nothing.
  if (isControl || hasNameSource(node)) {
    try {
      const name = computeAccessibleName(node).replace(/\s+/g, ' ').trim();
      if (name !== '') return name;
    } catch {
      // A detached node: use the text.
    }
  }
  return isControl ? '' : contentName(node);
}

function contentName(node: Element): string {
  const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (text !== '') return text;
  const image = node.querySelector?.('img[alt]');
  const alt = image === null || image === undefined ? '' : attribute(image, 'alt').trim();
  return alt !== '' ? alt : attribute(node, 'title').trim();
}

const NAME_ATTRIBUTES = ['aria-label', 'aria-labelledby', 'alt', 'title'] as const;
const NAMED_BY_TAG: ReadonlySet<string> = new Set(['img', 'svg', 'area', 'input', 'button']);

function hasNameSource(node: Element): boolean {
  if (NAMED_BY_TAG.has(tagName(node))) return true;
  return NAME_ATTRIBUTES.some((name) => node.hasAttribute(name));
}

export type HiddenCache = WeakMap<Element, boolean>;

/**
 * Is this element outside the accessibility tree? One style read for each element, with a memo: the
 * `isInaccessible` of the library walks the ancestors again for each element.
 */
export function isHiddenFromAccessibility(node: Element, cache: HiddenCache): boolean {
  // Iterative, because the page controls the tree depth.
  const chain: Element[] = [];
  let current: Element | null = node;
  let inherited = false;
  while (current !== null) {
    const known = cache.get(current);
    if (known !== undefined) {
      inherited = known;
      break;
    }
    chain.push(current);
    current = current.parentElement;
  }
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const element = chain[index];
    if (element === undefined) break;
    inherited = inherited || subtreeInaccessible(element);
    cache.set(element, inherited);
  }
  return inherited;
}

function subtreeInaccessible(element: Element): boolean {
  if (NEVER_HIDDEN_ROOTS.has(tagName(element))) return false;
  // The `hidden` property is a string for `hidden="until-found"`, and the library tests for `true`.
  // A browser keeps that content out of the accessibility tree.
  if (element.hasAttribute('hidden')) return true;
  try {
    const getComputedStyle = styleReaderFor(element);
    if (isSubtreeInaccessible(element, { getComputedStyle })) return true;
    // The subtree test of the library does not cover `visibility: hidden`.
    if (getComputedStyle(element).visibility !== 'hidden') return false;
    // The computed value is inherited: a root that hides the page until its script runs gives
    // `hidden` to each element.
    const { body } = element.ownerDocument;
    if (body === null || getComputedStyle(body).visibility !== 'hidden') return true;
    return (element as Partial<HTMLElement>).style?.visibility === 'hidden';
  } catch {
    return false;
  }
}

/**
 * The source of `display` and `visibility`: the computed style, or in a jsdom before 31 (no
 * cascade) the declared style of the element and the stylesheet selectors that hide.
 */
function styleReaderFor(element: Element): typeof window.getComputedStyle {
  const view = element.ownerDocument.defaultView;
  if (view !== null && typeof view.getComputedStyle === 'function' && !lacksCascade(view)) {
    return view.getComputedStyle.bind(view);
  }
  const hiders = hidingSelectors(element.ownerDocument);
  return (target: Element): CSSStyleDeclaration => {
    const declared = (target as Partial<HTMLElement>).style;
    if (
      declared !== undefined &&
      (declared.display === 'none' || declared.visibility === 'hidden')
    ) {
      return declared;
    }
    for (const rule of hiders) {
      try {
        if (target.matches(rule.selector)) return rule.style;
      } catch {
        // jsdom cannot evaluate the selector: skip it.
      }
    }
    return declared ?? (EMPTY_STYLE as CSSStyleDeclaration);
  };
}

/** The first jsdom whose computed style follows the CSS cascade. */
export const JSDOM_WITH_CASCADE = 31;

function lacksCascade(view: Window): boolean {
  const major = jsdomMajor(view);
  return major !== undefined && major < JSDOM_WITH_CASCADE;
}

/** The major version of the jsdom behind this window (from its user agent), or `undefined`. */
export function jsdomMajor(view: Pick<Window, 'navigator'>): number | undefined {
  const major = /jsdom\/(\d+)/i.exec(view.navigator.userAgent)?.[1];
  return major === undefined ? undefined : Number(major);
}

interface HidingRule {
  readonly selector: string;
  readonly style: CSSStyleDeclaration;
}

const HIDING_RULES = new WeakMap<Document, readonly HidingRule[]>();

/**
 * The stylesheet rules that hide their matches. Specificity and later rules are not modelled: a
 * control that the scan does not report costs less than a report of a closed menu.
 */
function hidingSelectors(doc: Document): readonly HidingRule[] {
  const known = HIDING_RULES.get(doc);
  if (known !== undefined) return known;
  const found: HidingRule[] = [];
  try {
    for (const sheet of doc.styleSheets) {
      for (const rule of sheet.cssRules) {
        const styleRule = rule as Partial<CSSStyleRule>;
        const style = styleRule.style;
        if (style === undefined || styleRule.selectorText === undefined) continue;
        if (style.display === 'none' || style.visibility === 'hidden') {
          found.push({ selector: styleRule.selectorText, style });
        }
      }
    }
  } catch {
    // jsdom could not parse the stylesheet: the collected rules still apply.
  }
  HIDING_RULES.set(doc, found);
  return found;
}

const EMPTY_STYLE: Pick<CSSStyleDeclaration, 'display' | 'visibility'> = {
  display: '',
  visibility: '',
};

/** Whether the element has a pointer cursor. `undefined` (unknown, not "no") for no cursor. */
export function looksClickableByCursor(node: Element): boolean | undefined {
  try {
    const view = node.ownerDocument?.defaultView;
    if (view == null || typeof view.getComputedStyle !== 'function') return undefined;
    const cursor = view.getComputedStyle(node).cursor;
    if (cursor === '' || cursor == null) return undefined;
    return cursor === 'pointer';
  } catch {
    return undefined;
  }
}

/** The length of the rendered text, without script, style, noscript, template and hidden text. */
export function visibleTextLength(doc: Document): number {
  const body = doc.body;
  if (body == null) return 0;
  // The walk reads the page in place: an insert in jsdom costs the depth of the node.
  const walker = doc.createTreeWalker(body, SHOW_ELEMENTS_AND_TEXT, (node) =>
    node.nodeType === ELEMENT_NODE && isUnrendered(node as Element) ? FILTER_REJECT : FILTER_ACCEPT,
  );
  let text = '';
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    text += node.nodeValue ?? ''; // an element has no value
  }
  return text.replace(/\s+/g, ' ').trim().length;
}

function isUnrendered(element: Element): boolean {
  if (UNRENDERED_TAGS.has(element.localName) || element.hasAttribute('hidden')) return true;
  const style = element.getAttribute('style');
  return style !== null && INLINE_HIDDEN.test(style);
}

const UNRENDERED_TAGS: ReadonlySet<string> = new Set(['script', 'style', 'noscript', 'template']);

/** The `NodeFilter` constants. The global does not exist where jsdom supplies the document. */
const ELEMENT_NODE = 1;
const SHOW_ELEMENTS_AND_TEXT = 0x1 | 0x4 | 0x8; // elements, text, CDATA sections
const FILTER_ACCEPT = 1;
const FILTER_REJECT = 2;
