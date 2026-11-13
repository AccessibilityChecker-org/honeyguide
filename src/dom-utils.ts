/**
 * DOM helpers shared by the element-level rules.
 *
 * Everything here must work in a real browser AND in jsdom, so it leans on tag
 * names, attributes and structure rather than computed layout, which jsdom does
 * not produce. The one function that does read computed style says so and
 * returns `undefined` when style is unavailable, rather than guessing.
 *
 * On nullability: TypeScript's DOM library types are optimistic
 * about nullability. `document.body` is declared non-null but is genuinely null
 * for a document with no body, which the app-shell fixtures produce, and a
 * detached node can have no `ownerDocument`. These helpers run against
 * documents Honeyguide did not build, so the runtime guards stay; the lint rule
 * that calls them redundant is switched off for this module in .oxlintrc.json.
 */

import { computeAccessibleName, isSubtreeInaccessible } from 'dom-accessibility-api';

export const NATIVE_INTERACTIVE: ReadonlySet<string> = new Set([
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'option',
  'label',
]);

export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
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

/** Lowercased tag name, or the empty string for a node that has none. */
export function tagName(node: Element): string {
  return (node.tagName || '').toLowerCase();
}

/** An attribute value, or the empty string. Never null, so callers can test it directly. */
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

/**
 * The scan that runs now, or `null` between scans.
 *
 * A rule asks the same question about each element of a subtree, and each
 * answer needs the ancestors or the descendants of the element. Without a
 * memo, a page of N elements below D levels costs N times D steps, and each
 * step is slow in jsdom. A memo lives for one scan only, because a page can
 * change between two scans.
 */
let currentScan: { readonly tree: ParentNode } | null = null;

/** Run one scan of `root` with memos for the helpers below. The DOM must not change during `work`. */
export function withScanMemo<Result>(root: ParentNode, work: () => Result): Result {
  const outer = currentScan;
  // The root of a tree is a document, a shadow root or an element without a parent.
  currentScan = { tree: root.getRootNode() as ParentNode };
  try {
    return work();
  } finally {
    currentScan = outer;
  }
}

/**
 * A memo that `create` makes once for each scan. The returned function gives
 * the memo of the scan that runs now, and `null` between scans: a caller then
 * computes each answer again.
 */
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

/**
 * The nearest element for which `test` holds: the start element or one of its
 * ancestors.
 *
 * The walk stops at the first element with a known answer and then records the
 * answer for each element it passed, so one memo tests each element once.
 */
function nearest(
  start: Element | null,
  memo: WeakMap<Element, Element | null>,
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

type NearestMemo = WeakMap<Element, Element | null>;

/** True when an ANCESTOR is already a control, so the rule does not double-flag. */
export function withinControl(node: Element): boolean {
  const control = nearest(
    node.parentElement,
    enclosingControls() ?? new WeakMap(),
    (element) => isNativelyInteractive(element) || hasInteractiveRole(element),
  );
  return control !== null;
}

const enclosingControls = perScan((): NearestMemo => new WeakMap());

/**
 * The nearest element with this tag name, the element itself included: the
 * same answer as `node.closest(tag)`.
 */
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

/**
 * Does the element contain a descendant that matches `selector`? The same
 * answer as `node.querySelector(selector) !== null`, for an element of the
 * scanned tree.
 *
 * A query for each element reads the subtree of each element, and nested
 * elements then read the same descendants again. In a scan, one query over the
 * tree marks each ancestor of a match.
 */
export function hasDescendant(node: Element, selector: string): boolean {
  const bySelector = holders();
  if (currentScan === null || bySelector === null) return node.querySelector(selector) !== null;
  let found = bySelector.get(selector);
  if (found === undefined) {
    found = new WeakSet();
    for (const match of currentScan.tree.querySelectorAll(selector)) {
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
 * The element's accessible name, by the accname algorithm.
 *
 * `computeAccessibleName` is dom-accessibility-api's — the implementation
 * Testing Library and axe-core use — so `aria-labelledby` precedence, hidden
 * subtrees, `<label>` association, `alt`, `title` and the rest follow the
 * spec rather than an approximation of it. One deliberate extension: a
 * role-less container (a `<div onclick>`) has no name by the spec, because
 * generic roles do not name from content, yet what the naming rules judge is
 * whether the thing a user clicks SAYS anything. For those, and only those,
 * the collapsed text content stands in.
 */
export function accessibleName(node: Element): string {
  const isControl = isNativelyInteractive(node) || hasInteractiveRole(node);
  // The full computation runs wherever it CAN produce a name: a control, or an
  // element carrying one of the name-bearing attributes. A bare role-less
  // container has no name from content by the spec, so for it the computation
  // would walk the whole subtree -- reading computed style per descendant --
  // only to return nothing; eight hundred nested clickable divs took seconds
  // that way. Gating on "control or aria-label" alone dropped `alt` and
  // `title` names, which is what `nonsemantic-control`'s images run on.
  if (isControl || hasNameSource(node)) {
    try {
      const name = computeAccessibleName(node).replace(/\s+/g, ' ').trim();
      if (name !== '') return name;
    } catch {
      // A detached or exotic node: fall through to the text.
    }
  }
  return isControl ? '' : contentName(node);
}

/** What a reader would take a role-less element to say: its text, an image's alt, its title. */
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

/** Per-scan memo for `isHiddenFromAccessibility`; one per `scan()` call. */
export type HiddenCache = WeakMap<Element, boolean>;

/**
 * Is this element outside the accessibility tree — `hidden`, `display: none`,
 * `visibility: hidden`, or under `aria-hidden="true"`?
 *
 * The per-element test is dom-accessibility-api's `isSubtreeInaccessible`,
 * which reads computed style where a browser provides it and falls back to
 * attributes in jsdom. The walk up the ancestors is done here, memoised, so a
 * page of N elements costs N style reads rather than N × depth: the library's
 * own `isInaccessible` re-walks and re-reads for every element, and 800 nested
 * clickable divs took three minutes in jsdom, whose `getComputedStyle` is not
 * cheap. A control nobody can see or reach is not a barrier, and reporting one
 * as a blocker sent people to fix menus that were closed.
 */
export function isHiddenFromAccessibility(node: Element, cache: HiddenCache): boolean {
  // Iterative: find the nearest ancestor with a memoised answer, then fill in
  // downwards. A recursive form would be bounded by the tree depth, which the
  // page controls.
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

/**
 * `<html>` and `<body>` are never themselves hidden, whatever their style says.
 *
 * `<body style="display:none">` is the anti-flicker pattern a site's own
 * JavaScript removes on load. `HtmlDocument` has carried this exemption with
 * the incident attached; the DOM engine's filter arrived without it, and every
 * element-level rule went inapplicable on such pages -- which reads as "no
 * controls", not "the scan saw nothing".
 */
const NEVER_HIDDEN_ROOTS: ReadonlySet<string> = new Set(['html', 'body']);

function subtreeInaccessible(element: Element): boolean {
  if (NEVER_HIDDEN_ROOTS.has(tagName(element))) return false;
  try {
    const getComputedStyle = styleReaderFor(element);
    if (isSubtreeInaccessible(element, { getComputedStyle })) return true;
    // The library's subtree test covers `hidden`, `aria-hidden` and
    // `display: none`; `visibility: hidden` is only in its full walk, which is
    // not used here. It removes the element from the tree all the same.
    return getComputedStyle(element).visibility === 'hidden';
  } catch {
    return false;
  }
}

/**
 * Where `display` and `visibility` are read from.
 *
 * In a browser, the real computed style. jsdom has no layout, and its
 * `getComputedStyle` resolves inherited properties by walking every ancestor
 * on every call, so on nested markup the cost is quadratic -- eight hundred
 * nested divs took over a second. There, the element's own declared style is
 * read, plus one pass over the document's stylesheets for the selectors that
 * hide: `.menu { display: none }` is the common case and reading inline style
 * alone had silently stopped detecting it.
 */
function styleReaderFor(element: Element): typeof window.getComputedStyle {
  const view = element.ownerDocument.defaultView;
  if (view !== null && typeof view.getComputedStyle === 'function' && !isJsdom(view)) {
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
        // A selector jsdom cannot evaluate: skip it.
      }
    }
    return declared ?? (EMPTY_STYLE as CSSStyleDeclaration);
  };
}

/** jsdom names itself in its user agent; there is no other flag for "no layout". */
function isJsdom(view: Window): boolean {
  return /jsdom/i.test(view.navigator.userAgent);
}

interface HidingRule {
  readonly selector: string;
  readonly style: CSSStyleDeclaration;
}

const HIDING_RULES = new WeakMap<Document, readonly HidingRule[]>();

/**
 * The stylesheet rules that hide what they match, collected once per document.
 *
 * Specificity and later overrides are not modelled: a rule that hides is taken
 * to hide. That is the same approximation the inline-only reading made in the
 * other direction, and it errs towards not reporting a control that CSS may
 * have shown again -- the cheaper mistake for a check whose false positives
 * send people to fix menus that were closed.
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
    // A stylesheet jsdom could not parse: what was collected still applies.
  }
  HIDING_RULES.set(doc, found);
  return found;
}

const EMPTY_STYLE: Pick<CSSStyleDeclaration, 'display' | 'visibility'> = {
  display: '',
  visibility: '',
};

/**
 * Whether the element is styled as clickable.
 *
 * Returns `undefined` when computed style is unavailable (jsdom), which callers
 * must treat as "unknown" rather than "no": this signal only ever produces a
 * needs-review result, never a violation.
 */
export function looksClickableByCursor(node: Element): boolean | undefined {
  try {
    const view = node.ownerDocument?.defaultView;
    if (view == null || typeof view.getComputedStyle !== 'function') return undefined;
    const memo = cursorMemo();
    if (memo !== null && !mayHaveCursor(node, view, memo)) return undefined;
    const cursor = view.getComputedStyle(node).cursor;
    if (cursor === '' || cursor == null) return undefined;
    return cursor === 'pointer';
  } catch {
    return undefined;
  }
}

/**
 * Can this element have a cursor in the computed style of jsdom?
 *
 * jsdom 25 resolves each inherited property through all ancestors for each
 * `getComputedStyle` call, so the call costs the depth of the element. Its
 * `cursor` is not one of those properties: it comes only from
 * a stylesheet rule that matches the element, from the inline style, or from
 * the stylesheet of jsdom itself, which gives a pointer to image-map areas
 * only. Most elements have none of these, and for them the answer needs no
 * computed style. The test accepts more than that cascade does (each rule that
 * names a cursor, in each medium), so it can only send an element to the real
 * computed style, never keep one from it.
 *
 * jsdom 31 computes the cursor as a browser does, and its computed style is
 * fast. There, each element goes to the real computed style.
 */
function mayHaveCursor(node: Element, view: Window, memo: CursorMemo): boolean {
  if (memo.selectors === undefined) memo.selectors = cursorSelectors(node.ownerDocument, view);
  const selectors = memo.selectors;
  if (selectors === null) return true;
  if (node.localName === 'area' || (node as Partial<HTMLElement>).style?.cursor) return true;
  return selectors.some((selector) => {
    try {
      return node.matches(selector);
    } catch {
      return false; // a selector jsdom cannot evaluate matches nothing in its cascade either
    }
  });
}

interface CursorMemo {
  /**
   * The selectors of the stylesheet rules that name a cursor. `undefined`
   * before the first read in a scan. `null` when the cascade is not the one
   * described above: each element can then have a cursor.
   */
  selectors: readonly string[] | null | undefined;
}

const cursorMemo = perScan((): CursorMemo => ({ selectors: undefined }));

function cursorSelectors(doc: Document, view: Window): readonly string[] | null {
  // The cascade above gives the root element an empty cursor. A cascade with
  // initial values and inheritance gives it `auto`.
  if (!isJsdom(view) || view.getComputedStyle(doc.documentElement).cursor !== '') return null;
  const found: string[] = [];
  const pending: CSSRuleList[] = Array.from(doc.styleSheets, (sheet) => sheet.cssRules);
  for (let rules = pending.pop(); rules !== undefined; rules = pending.pop()) {
    for (const rule of rules) {
      const { style, selectorText, cssRules } = rule as Partial<CSSStyleRule>;
      if (cssRules !== undefined) pending.push(cssRules);
      if (selectorText !== undefined && style?.getPropertyValue('cursor')) found.push(selectorText);
    }
  }
  return found;
}

/**
 * Length of the document's rendered text.
 *
 * Script, style, noscript and template contents are markup, not copy. So is
 * anything behind the `hidden` attribute or an inline `display: none` /
 * `visibility: hidden`: it renders for nobody, and counting it let an empty
 * app shell with a `<div hidden>` be reported as server-rendered. Class-based
 * hiding needs a style engine and is out of scope here.
 */
export function visibleTextLength(doc: Document): number {
  const body = doc.body;
  if (body == null) return 0;
  // The walk reads the page in place. A copy of the body without the hidden
  // parts costs one insert for each node, and an insert in jsdom costs the
  // depth of the node.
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

/** The `NodeFilter` constants: the global does not exist where jsdom supplies the document. */
const ELEMENT_NODE = 1;
const SHOW_ELEMENTS_AND_TEXT = 0x1 | 0x4 | 0x8; // elements, text, CDATA sections
const FILTER_ACCEPT = 1;
const FILTER_REJECT = 2;

const INLINE_HIDDEN = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|!|$)/i;
