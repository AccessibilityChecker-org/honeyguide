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
 * that calls them redundant is switched off for this module in eslint.config.js.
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

/** True when an ANCESTOR is already a control, so the rule does not double-flag. */
export function withinControl(node: Element): boolean {
  let current: Element | null = node.parentElement;
  while (current !== null) {
    if (isNativelyInteractive(current) || hasInteractiveRole(current)) return true;
    current = current.parentElement;
  }
  return false;
}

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
  const labelled = node.hasAttribute('aria-label') || node.hasAttribute('aria-labelledby');
  // A role-less container has no name from content by the spec, so the full
  // computation would walk its whole subtree -- reading computed style per
  // descendant -- only to return nothing. Eight hundred nested clickable divs
  // took seconds that way. It is run when it can produce a name: a control,
  // or anything explicitly labelled.
  if (isControl || labelled) {
    try {
      const name = computeAccessibleName(node).replace(/\s+/g, ' ').trim();
      if (name !== '') return name;
    } catch {
      // A detached or exotic node: fall through to the text.
    }
  }
  if (isControl) return '';
  return (node.textContent ?? '').replace(/\s+/g, ' ').trim();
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

function subtreeInaccessible(element: Element): boolean {
  try {
    return isSubtreeInaccessible(element, { getComputedStyle: styleReaderFor(element) });
  } catch {
    return false;
  }
}

/**
 * Where `display` and `visibility` are read from.
 *
 * In a browser, the real computed style: class-based hiding is the common
 * case, and it is what a user actually sees. jsdom has no layout, and its
 * `getComputedStyle` resolves inherited properties by walking every ancestor
 * on every call, so on nested markup the cost is quadratic — eight hundred
 * nested divs took over a second. There, only the element's own declared
 * style is read; the memo in `isHiddenFromAccessibility` carries a hidden
 * ancestor's state down, which is the one inheritance that matters here.
 */
function styleReaderFor(element: Element): typeof window.getComputedStyle {
  const view = element.ownerDocument.defaultView;
  if (view !== null && typeof view.getComputedStyle === 'function' && !isJsdom(view)) {
    return view.getComputedStyle.bind(view);
  }
  return (target: Element): CSSStyleDeclaration => {
    // Not every element has a `style` (MathML in jsdom, for one).
    const declared = (target as Partial<HTMLElement>).style;
    return declared ?? (EMPTY_STYLE as CSSStyleDeclaration);
  };
}

/** jsdom names itself in its user agent; there is no other flag for "no layout". */
function isJsdom(view: Window): boolean {
  return /jsdom/i.test(view.navigator.userAgent);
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
    const cursor = view.getComputedStyle(node).cursor;
    if (cursor === '' || cursor == null) return undefined;
    return cursor === 'pointer';
  } catch {
    return undefined;
  }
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
  const clone = body.cloneNode(true) as Element;
  const unrendered = 'script, style, noscript, template, [hidden]';
  for (const stripped of clone.querySelectorAll(unrendered)) stripped.remove();
  for (const styled of clone.querySelectorAll('[style]')) {
    if (INLINE_HIDDEN.test(styled.getAttribute('style') ?? '')) styled.remove();
  }
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim().length;
}

const INLINE_HIDDEN = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|!|$)/i;
