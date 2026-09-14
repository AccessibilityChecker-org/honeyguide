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
 * A cheap approximation of the accessible name. Not the full ARIA name
 * computation, which needs layout: enough to tell "Add to cart" from "click
 * here", which is what the naming rules judge.
 */
export function approximateName(node: Element): string {
  // aria-labelledby wins over aria-label. Reversing the two picks the wrong
  // source whenever both are present, which is exactly when it matters.
  // https://www.w3.org/TR/wai-aria/#aria-labelledby
  const labelledBy = nameFromLabelledBy(node);
  if (labelledBy !== '') return labelledBy;

  const ariaLabel = attribute(node, 'aria-label').trim();
  if (ariaLabel !== '') return ariaLabel;

  const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (text !== '') return text;

  const value = attribute(node, 'value').trim();
  if (value !== '') return value;

  const imageAlt = node.querySelector?.('img[alt]');
  const alt = imageAlt === null || imageAlt === undefined ? '' : attribute(imageAlt, 'alt').trim();
  if (alt !== '') return alt;

  return attribute(node, 'title').trim();
}

function nameFromLabelledBy(node: Element): string {
  const ids = attribute(node, 'aria-labelledby').trim();
  const doc = node.ownerDocument;
  if (ids === '' || doc == null) return '';
  const parts = ids
    .split(/\s+/)
    .map((id) => doc.getElementById(id))
    .filter((element): element is HTMLElement => element !== null)
    .map((element) => (element.textContent ?? '').trim())
    .filter((text) => text !== '');
  return parts.join(' ').trim();
}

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
