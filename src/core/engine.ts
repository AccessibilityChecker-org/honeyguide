/**
 * Honeyguide's standalone scanning engine.
 *
 * No axe-core dependency: it gathers candidate nodes per rule, runs the rule's
 * engine-neutral `evaluate`, and assembles a results object shaped like axe's
 * (violations / incomplete / passes / inapplicable, each with `nodes`) so
 * downstream code and expectations carry over. The axe adapter is an
 * ALTERNATIVE front end for the same rules; this engine is the default.
 */

import { InvalidArgumentError } from '../errors.js';
import type { Rule, RuleContext, RuleData, RuleVerdict } from '../define-rule.js';
import { HONEYGUIDE_TAG, formatMessage } from '../define-rule.js';
import { isHiddenFromAccessibility, withScanMemo } from '../dom-utils.js';
import type { HiddenCache } from '../dom-utils.js';
import { rules as allRules } from '../registry.js';
import type { AgentImpact, AxeImpact } from '../severity.js';
import { assertKnownKeys, assertStringArray, isRecord, optionsObject } from '../validate.js';

export type ResultKind = 'pass' | 'fail' | 'incomplete';

export interface NodeResult {
  /** A short, human-readable CSS path to the offending node. */
  readonly target: readonly string[];
  /** The node's outer HTML, truncated. */
  readonly html: string;
  readonly data: RuleData | null;
  /** The rule's message for this outcome, with `{{token}}` values filled in. */
  readonly message?: string;
  /**
   * Other elements the rule pointed at with `this.relatedNodes(...)`, as CSS
   * paths. Empty when the rule named none. axe keeps these too, and a rule that
   * runs on both engines should not lose them on one of them.
   */
  readonly relatedTargets: readonly string[];
}

/**
 * A node as it appears in an enriched result: this engine's fields, plus the
 * ones axe supplies when the findings came from there.
 *
 * `enrich` preserves everything an axe node carried, and these are what it
 * carries. Declaring only the four fields above meant the data was present at
 * runtime and invisible to a TypeScript consumer — the type saying it was not
 * there, which is the defect this exists to avoid.
 */
export interface EnrichedNodeResult extends NodeResult {
  /** axe's human-readable remediation for this node. */
  readonly failureSummary?: string;
  /** axe's per-node severity, which is `null` on a passing rule. */
  readonly impact?: AxeImpact | null;
  /** axe's per-check detail: the checks that passed, all matched, or none matched. */
  readonly any?: readonly unknown[];
  readonly all?: readonly unknown[];
  readonly none?: readonly unknown[];
}

export interface HoneyguideFindingMeta {
  readonly agentImpact: AgentImpact;
  readonly wcag: string | null;
  readonly failureCode: string | null;
  readonly rationale: string;
  readonly remediation: string;
  readonly references: readonly string[];
}

export interface RuleResult {
  readonly id: string;
  readonly impact: AxeImpact;
  readonly tags: readonly string[];
  readonly description: string;
  readonly help: string;
  readonly helpUrl: string;
  readonly honeyguide: HoneyguideFindingMeta;
  readonly nodes: readonly NodeResult[];
}

export interface ScanResults {
  readonly violations: RuleResult[];
  readonly incomplete: RuleResult[];
  readonly passes: RuleResult[];
  readonly inapplicable: RuleResult[];
}

export interface ScanOptions {
  /** Restrict the run to these rule ids, with or without the `honeyguide-` prefix. */
  readonly rules?: readonly string[];
}

const MAX_NODE_HTML = 400;
/**
 * How long a path may grow. Past this, undifferentiated nesting (a thousand
 * bare `<div>`s) would make every target a page of text; the chain is cut and
 * may then match more than one element, which the length itself signals.
 */
const MAX_CSS_PATH_SEGMENTS = 24;

/** What `scan` will accept as a root. Structural, so jsdom and browser nodes both fit. */
interface ScannableNode {
  readonly nodeType: number;
  readonly ownerDocument?: Document | null;
  querySelectorAll(selector: string): ArrayLike<Element>;
}

const DOCUMENT_NODE = 9;
const ELEMENT_NODE = 1;

function isScannable(value: unknown): value is ScannableNode {
  return (
    isRecord(value) &&
    typeof value['nodeType'] === 'number' &&
    typeof value['querySelectorAll'] === 'function'
  );
}

interface Scope {
  readonly document: Document;
  readonly root: ParentNode;
}

/**
 * Resolve and VALIDATE the root to scan.
 *
 * Callers reach for `scan()` with a jQuery object, a string of HTML or `null`
 * often enough that guessing is not good enough: each one gets a message
 * naming the problem instead of a `TypeError` from somewhere inside a rule.
 */
function resolveScope(root: unknown): Scope {
  if (root === undefined || root === null) {
    const globalDocument = typeof document === 'undefined' ? null : document;
    if (globalDocument === null) {
      throw new InvalidArgumentError(
        'scan() found no global document. Pass a Document or Element explicitly, ' +
          'for example scan(new JSDOM(html).window.document).',
      );
    }
    return { document: globalDocument, root: globalDocument };
  }

  if (!isScannable(root)) {
    throw new InvalidArgumentError(
      'scan(root) must be a Document or Element. Received ' +
        `${describeRoot(root)}. If you have an HTML string, parse it first ` +
        '(jsdom, Playwright, or the browser DOM).',
      { details: { received: describeRoot(root) } },
    );
  }

  if (root.nodeType === DOCUMENT_NODE) {
    const asDocument = root as unknown as Document;
    return { document: asDocument, root: asDocument };
  }
  if (root.nodeType === ELEMENT_NODE) {
    const owner = root.ownerDocument;
    if (owner == null) {
      throw new InvalidArgumentError(
        'scan(root) received an Element that is not attached to a Document.',
      );
    }
    return { document: owner, root: root as unknown as Element };
  }
  throw new InvalidArgumentError(
    `scan(root) must be a Document or Element, received a node of type ${root.nodeType}.`,
    { details: { nodeType: root.nodeType } },
  );
}

function describeRoot(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return 'a string';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

/** Validate `options` and turn it into the set of rules to run. */
/** Everything `scan` understands. A key outside this list is a caller mistake. */
const KNOWN_SCAN_OPTIONS = ['rules'] as const;

function selectRules(options: unknown): readonly Rule[] {
  const parsed = optionsObject(options, 'scan(options)');
  // A misspelled option is silently the default scan otherwise, which is a
  // different scan from the one that was asked for.
  assertKnownKeys(parsed, KNOWN_SCAN_OPTIONS, 'scan(options)');

  const requested = parsed['rules'];
  if (requested === undefined) return allRules.filter((rule) => rule.enabled);

  assertStringArray(requested, 'scan(options).rules');
  const known = new Set(allRules.map((rule) => rule.id));
  const wanted = requested.map((id) =>
    id.startsWith(`${HONEYGUIDE_TAG}-`) ? id : `${HONEYGUIDE_TAG}-${id}`,
  );

  // One good id and one typo used to run a partial scan without saying so.
  const unknown = wanted.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(
      `scan(options).rules names unknown rule(s): ${unknown.join(', ')}. ` +
        `Known ids: ${[...known].join(', ')}`,
      { details: { unknown, known: [...known] } },
    );
  }

  const selected = allRules.filter((rule) => rule.enabled && wanted.includes(rule.id));
  if (selected.length === 0) {
    throw new InvalidArgumentError('scan(options).rules matched no enabled rule.', {
      details: { requested: wanted },
    });
  }
  return selected;
}

/**
 * Scan a Document or Element for agent-accessibility barriers. Synchronous, no
 * network.
 *
 * @throws {InvalidArgumentError} when `root` or `options` are not usable.
 */
export function scan(root?: unknown, options?: unknown): ScanResults {
  const scope = resolveScope(root);
  return runRules(scope.root, selectRules(options));
}

/**
 * Run a specific set of rules against an already-resolved scope.
 *
 * Exported so the engine's own guarantees can be tested with rules built for
 * the purpose: that a rule which throws is recorded as inconclusive rather than
 * ending the scan, and that the rules after it still run. Not re-exported from
 * the package root, because callers select rules by id through `scan`.
 */
export function runRules(root: ParentNode, active: readonly Rule[]): ScanResults {
  return withScanMemo(root, () => runEachRule(root, active));
}

function runEachRule(root: ParentNode, active: readonly Rule[]): ScanResults {
  const violations: RuleResult[] = [];
  const incomplete: RuleResult[] = [];
  const passes: RuleResult[] = [];
  const inapplicable: RuleResult[] = [];

  // One memo of "is this element hidden?" for the whole scan: every rule asks
  // it of the same elements, and the answer does not change mid-scan.
  const hidden: HiddenCache = new WeakMap();
  const memo: PathMemo = {
    positions: new WeakMap(),
    singletons: new Map(),
    ids: { built: false, counts: new Map() },
  };
  for (const rule of active) {
    const matched = gatherCandidates(root, rule, hidden);
    if (matched.length === 0) {
      inapplicable.push(ruleResult(rule, [], null));
      continue;
    }

    const buckets: Record<ResultKind, NodeResult[]> = { fail: [], incomplete: [], pass: [] };
    for (const node of matched) {
      const context = new CollectingRuleContext();
      const verdict = runEvaluate(rule, node, context);
      buckets[kindOf(verdict)].push(serializeNode(context, node, memo));
    }
    if (buckets.fail.length > 0) violations.push(ruleResult(rule, buckets.fail, 'fail'));
    if (buckets.incomplete.length > 0) {
      incomplete.push(ruleResult(rule, buckets.incomplete, 'incomplete'));
    }
    if (buckets.pass.length > 0) passes.push(ruleResult(rule, buckets.pass, 'pass'));
  }

  return { violations, incomplete, passes, inapplicable };
}

function kindOf(verdict: RuleVerdict): ResultKind {
  if (verdict === false) return 'fail';
  if (verdict === undefined) return 'incomplete';
  return 'pass';
}

/** A rule that throws is inconclusive, never a crashed scan. */
function runEvaluate(rule: Rule, node: Element, context: RuleContext): RuleVerdict {
  try {
    return rule.evaluate.call(context, node, rule.options);
  } catch {
    return undefined;
  }
}

function gatherCandidates(root: ParentNode, rule: Rule, hidden: HiddenCache): Element[] {
  const found: Element[] = [];
  try {
    // Include the root element itself when it matches, which page-level rules
    // with an `html` selector rely on.
    const asElement = root as Element;
    if (typeof asElement.matches === 'function' && asElement.matches(rule.selector)) {
      found.push(asElement);
    }
    for (const node of root.querySelectorAll(rule.selector)) found.push(node);
  } catch {
    return []; // an invalid selector yields no candidates rather than an exception
  }
  // What is outside the accessibility tree is outside the rules too, unless a
  // rule says otherwise: hidden controls are not barriers.
  const reachable = rule.includeHidden
    ? found
    : found.filter((node) => !isHiddenFromAccessibility(node, hidden));
  if (rule.matches === null) return reachable;
  return reachable.filter((node) => safeMatches(rule, node));
}

function safeMatches(rule: Rule, node: Element): boolean {
  try {
    return rule.matches?.(node) === true;
  } catch {
    return false;
  }
}

/**
 * The `this` handed to a rule's `evaluate`. Arrow properties rather than
 * methods, so `this.data(...)` works no matter how the engine invokes the rule.
 */
class CollectingRuleContext implements RuleContext {
  private collected: RuleData | null = null;
  private relatedElements: readonly Element[] = [];

  readonly data = (value: RuleData): void => {
    this.collected = value;
  };

  readonly relatedNodes = (nodes: readonly Element[]): void => {
    this.relatedElements = nodes;
  };

  get attachedData(): RuleData | null {
    return this.collected;
  }

  get related(): readonly Element[] {
    return this.relatedElements;
  }
}

/**
 * Per-scan memo of each element's `:nth-of-type` position.
 *
 * Computed once per parent by one pass over its children. Walking the
 * preceding siblings per reported element was quadratic in sibling count and
 * blocked the event loop on a long product grid — and every rule reports into
 * the same parents, so the memo is shared across the scan.
 */
type PositionCache = WeakMap<Element, Map<Element, number | null>>;

/** Everything `cssPath` memoises across one scan. */
interface PathMemo {
  readonly positions: PositionCache;
  readonly singletons: SingletonCache;
  readonly ids: IdCounts;
}

function serializeNode(context: CollectingRuleContext, node: Element, memo: PathMemo): NodeResult {
  return {
    target: [cssPath(node, memo)],
    html: shallowMarkup(node),
    data: context.attachedData,
    relatedTargets: context.related.map((related) => cssPath(related, memo)),
  };
}

/**
 * The element's own tag, with its attributes, and a marker for what it contains.
 *
 * `outerHTML.slice(0, 400)` serialised the WHOLE subtree first and cut it
 * afterwards: on a deeply nested DOM that threw `RangeError` mid-scan, and on
 * a large one it copied megabytes to keep four hundred characters. This writes
 * only what the reader needs to recognise the element.
 */
function shallowMarkup(node: Element): string {
  const tag = node.tagName.toLowerCase();
  let attributes = '';
  for (const attribute of node.attributes) {
    const value =
      attribute.value.length > 60 ? `${attribute.value.slice(0, 57)}...` : attribute.value;
    attributes += ` ${attribute.name}="${escapeAttribute(value)}"`;
    if (attributes.length > MAX_NODE_HTML - 40) {
      attributes += ' ...';
      break;
    }
  }
  // A void element has no end tag; `<img></img>` is not markup that exists.
  if (VOID_ELEMENTS.has(tag)) return `<${tag}${attributes}>`.slice(0, MAX_NODE_HTML);
  const inner =
    node.childElementCount > 0 ? `...${node.childElementCount} child element(s)...` : ownText(node);
  return `<${tag}${attributes}>${inner}</${tag}>`.slice(0, MAX_NODE_HTML);
}

/** For an element without child elements only: `textContent` reads the whole subtree. */
function ownText(node: Element): string {
  const text = node.textContent.replace(/\s+/g, ' ').trim();
  return text.length > 80 ? `${text.slice(0, 77)}...` : escapeText(text);
}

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

/** The serialisation `outerHTML` would have produced for an attribute value. */
function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * A CSS path that resolves to this element and to nothing else.
 *
 * `#id` when it has one. Otherwise a chain of child combinators from an
 * ancestor that is on its own in the document — `main`, `body`, an ancestor
 * with an id — down to the element, each segment carrying `:nth-of-type` when
 * the element has same-tag siblings. That is unique by construction, so no
 * document query is needed to check it: a version that verified uniqueness
 * with `querySelectorAll` per reported node was quadratic on a long product
 * grid and hung the scan. A fixed depth of four was the previous defect — two
 * cards in different rows got the same path — so the chain is bounded by
 * structure, not by a count.
 */
function cssPath(node: Element, memo: PathMemo): string {
  if (hasUniqueId(node, memo.ids)) return `#${escapeIdentifier(node.id)}`;
  const parts: string[] = [];
  let current: Element | null = node;
  while (current !== null && parts.length < MAX_CSS_PATH_SEGMENTS) {
    if (hasUniqueId(current, memo.ids)) {
      parts.unshift(`#${escapeIdentifier(current.id)}`);
      break;
    }
    parts.unshift(describeElement(current, memo.positions));
    if (isSingletonTag(current, memo.singletons)) break;
    current = current.parentElement;
  }
  return parts.join(' > ');
}

/**
 * An id is a locator only if it is the element's alone. Duplicate ids are one
 * of the commonest real malformations, and `#dup` on two different links sent
 * a browser-driving consumer to the wrong one. `getElementById` returns the
 * first holder, in constant time.
 */
function hasUniqueId(element: Element, ids: IdCounts): boolean {
  if (element.id === '') return false;
  if (!ids.built) {
    // One pass per scan. `getElementById` finds the FIRST holder, so it cannot
    // say whether a second exists, and the first duplicate kept its `#id`.
    for (const holder of element.ownerDocument.querySelectorAll('[id]')) {
      ids.counts.set(holder.id, (ids.counts.get(holder.id) ?? 0) + 1);
    }
    ids.built = true;
  }
  return ids.counts.get(element.id) === 1;
}

/** Per-scan count of each id's holders; built on first use. */
interface IdCounts {
  built: boolean;
  readonly counts: Map<string, number>;
}

/**
 * Per-scan memo of which tag names occur exactly once in the document, so a
 * path can stop at `main` or `body` rather than climb to the root.
 */
type SingletonCache = Map<string, boolean>;

function isSingletonTag(element: Element, singletons: SingletonCache): boolean {
  const tag = element.tagName;
  const known = singletons.get(tag);
  if (known !== undefined) return known;
  const singleton = element.ownerDocument.getElementsByTagName(tag).length === 1;
  singletons.set(tag, singleton);
  return singleton;
}

function ruleResult(rule: Rule, nodes: readonly NodeResult[], kind: ResultKind | null): RuleResult {
  return {
    id: rule.id,
    impact: rule.axeImpact,
    tags: rule.tags,
    description: rule.description,
    help: rule.help,
    helpUrl: rule.helpUrl,
    honeyguide: {
      agentImpact: rule.agentImpact,
      wcag: rule.wcag,
      failureCode: rule.failureCode,
      rationale: rule.rationale,
      remediation: rule.remediation,
      references: rule.references,
    },
    nodes: nodes.map((node) => ({
      target: node.target,
      html: node.html,
      data: node.data,
      relatedTargets: node.relatedTargets,
      ...(kind === null
        ? {}
        : { message: formatMessage(rule.messages[kind], node.data ?? {}, rule.help) }),
    })),
  };
}

/**
 * Escape a string for use as a CSS identifier.
 *
 * Valid HTML ids and class names are not automatically valid CSS identifiers:
 * React's `:r0:` ids and Tailwind's `w-1/2` classes both produce selectors that
 * throw in `querySelector`. `CSS.escape` is the right tool and exists in every
 * browser; the fallback covers jsdom builds that do not expose it.
 *
 * @see https://drafts.csswg.org/cssom/#the-css.escape()-method
 */
function escapeIdentifier(value: string): string {
  const globalCss = (globalThis as { CSS?: { escape?: (value: string) => string } }).CSS;
  if (typeof globalCss?.escape === 'function') return globalCss.escape(value);
  return escapeIdentifierFallback(value);
}

/**
 * `CSS.escape`, for runtimes that do not ship it.
 *
 * `globalThis.CSS` is undefined in Node, so this is the path every CLI `--dom`
 * run and every jsdom consumer actually takes: it is the rule, not the
 * exception. A leading digit needs a HEX escape, not a backslash — `#\2col`
 * parses as U+002C followed by `ol` and finds nothing, so the reported target
 * did not locate the element it named.
 *
 * @see https://drafts.csswg.org/cssom/#serialize-an-identifier
 */
function escapeIdentifierFallback(value: string): string {
  if (value === '-') return '\\-';
  // Array.from splits on code points, so an astral character stays one unit.
  return Array.from(value, (character, index) => escapeCssChar(character, index, value)).join('');
}

function escapeCssChar(character: string, index: number, value: string): string {
  const code = character.codePointAt(0) ?? 0;
  // U+0000 is not representable in an identifier; CSSOM substitutes U+FFFD.
  if (code === 0) return '\uFFFD';
  // The trailing space terminates the hex escape, exactly as CSS.escape emits it.
  if (needsHexEscape(code, index, value)) return `\\${code.toString(16)} `;
  if (isCssNameChar(code)) return character;
  return `\\${character}`;
}

function needsHexEscape(code: number, index: number, value: string): boolean {
  if ((code >= 0x01 && code <= 0x1f) || code === 0x7f) return true;
  const isDigit = code >= 0x30 && code <= 0x39;
  if (index === 0 && isDigit) return true;
  return index === 1 && isDigit && value.startsWith('-');
}

/** The characters an identifier may carry unescaped: `[-_0-9A-Za-z]` and non-ASCII. */
function isCssNameChar(code: number): boolean {
  return (
    code >= 0x80 ||
    code === 0x2d ||
    code === 0x5f ||
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  );
}

function describeElement(element: Element, positions: PositionCache): string {
  let selector = element.tagName.toLowerCase();
  const firstClass = (element.getAttribute('class') ?? '')
    .trim()
    .split(/\s+/)
    .find((name) => name !== '');
  if (firstClass !== undefined) selector += `.${escapeIdentifier(firstClass)}`;
  const position = typePosition(element, positions);
  if (position !== null) selector += `:nth-of-type(${position})`;
  return selector;
}

function typePosition(element: Element, positions: PositionCache): number | null {
  const parent = element.parentElement;
  if (parent === null) return null;
  let table = positions.get(parent);
  if (table === undefined) {
    table = new Map();
    // One pass: count each tag and record every child's index within its tag,
    // then null out the tags that occur once, since `:nth-of-type(1)` on a
    // singleton adds nothing but noise.
    // The walk goes from sibling to sibling: in jsdom, each step of an
    // iteration over `parent.children` searches all the children for a name.
    const counts = new Map<string, number>();
    for (let child = parent.firstElementChild; child !== null; child = child.nextElementSibling) {
      const seen = (counts.get(child.tagName) ?? 0) + 1;
      counts.set(child.tagName, seen);
      table.set(child, seen);
    }
    for (const [child] of table) {
      if ((counts.get(child.tagName) ?? 0) < 2) table.set(child, null);
    }
    positions.set(parent, table);
  }
  return table.get(element) ?? null;
}
