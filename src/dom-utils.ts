/**
 * DOM helpers shared by the element-level rules.
 *
 * Everything here must work in a real browser AND in jsdom. jsdom has no
 * layout, so the helpers read tag names, attributes, structure and the
 * computed values of `display`, `visibility` and `cursor`, which jsdom 31
 * computes as a browser does. They read no size and no position.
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
 * which reads the computed style. The walk up the ancestors is done here,
 * memoised, so a page of N elements costs N style reads rather than N × depth:
 * the library's own `isInaccessible` re-walks and re-reads for every element,
 * and 800 nested clickable divs took three minutes in jsdom 25, whose
 * `getComputedStyle` is not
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
  // The `hidden` property is a string for `hidden="until-found"`, and the
  // library tests for `true`. A browser keeps that content out of the
  // accessibility tree all the same.
  if (element.hasAttribute('hidden')) return true;
  try {
    const getComputedStyle = styleReaderFor(element);
    if (isSubtreeInaccessible(element, { getComputedStyle })) return true;
    // The library's subtree test covers `aria-hidden` and `display: none`;
    // `visibility: hidden` is only in its full walk, which is not used here.
    // It removes the element from the tree all the same.
    return getComputedStyle(element).visibility === 'hidden';
  } catch {
    return false;
  }
}

/**
 * Where `display` and `visibility` are read from.
 *
 * In a browser and in jsdom 31 or later, the real computed style: media
 * queries, specificity, cascade layers and the rules of the browser itself
 * (a closed `<dialog>`, a `popover`) decide what a user sees, and only the
 * cascade knows them.
 *
 * An older jsdom has no such cascade, and its `getComputedStyle` resolves
 * inherited properties by walking every ancestor on every call, so on nested
 * markup the cost is quadratic -- eight hundred nested divs took over a
 * second. There, the element's own declared style is read, plus one pass over
 * the document's stylesheets for the selectors that hide.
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
        // A selector jsdom cannot evaluate: skip it.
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

/**
 * The major version of the jsdom behind this window, or `undefined` for a
 * browser. jsdom names itself in its user agent; there is no other flag.
 */
export function jsdomMajor(view: Window): number | undefined {
  const major = /jsdom\/(\d+)/i.exec(view.navigator.userAgent)?.[1];
  return major === undefined ? undefined : Number(major);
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
 * Returns `undefined` when the computed style gives no cursor, which callers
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
