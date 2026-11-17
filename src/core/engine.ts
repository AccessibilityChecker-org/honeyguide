/**
 * The DOM scanning engine: it runs each rule on its candidate nodes, and gives axe-shaped results.
 */

import { InvalidArgumentError } from '../errors.js';
import type { Rule, RuleContext, RuleData, RuleVerdict } from '../define-rule.js';
import { HONEYGUIDE_TAG, formatMessage } from '../define-rule.js';
import { isHiddenFromAccessibility, withScanMemo } from '../dom-utils.js';
import type { HiddenCache } from '../dom-utils.js';
import { rules as allRules } from '../registry.js';
import type { AgentImpact, AxeImpact } from '../severity.js';
import {
  assertKnownKeys,
  assertStringArray,
  describeValue,
  isRecord,
  optionsObject,
} from '../validate.js';

type ResultKind = 'pass' | 'fail' | 'incomplete';

/** One node of a finding. */
export interface NodeResult {
  readonly target: readonly string[];
  /** The markup of the node without its subtree, cut to a maximum length. */
  readonly html: string;
  readonly data: RuleData | null;
  /** The message of the rule for this outcome, with the `{{token}}` values. */
  readonly message?: string;
  /** The CSS paths of the elements that the rule passed to `this.relatedNodes(...)`. */
  readonly relatedTargets: readonly string[];
}

/** A node in an enriched result: the fields of this engine, plus the fields that axe supplies. */
export interface EnrichedNodeResult extends NodeResult {
  readonly failureSummary?: string;
  /** The severity that axe gives the node. `null` on a rule that passes. */
  readonly impact?: AxeImpact | null;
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

/** The result of one rule: its metadata and its nodes. */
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

/**
 * A rule that threw during a scan. The scan goes on, and the node of the error is in no result
 * list, so the normal message of the rule makes no claim about it.
 */
export interface RuleError {
  readonly ruleId: string;
  /** The CSS path of the node. `null` when the selector or `matches` of the rule threw. */
  readonly target: string | null;
  /** The `name` of the thrown value, or `'Error'` when the value has no string `name`. */
  readonly errorName: string;
}

/** The results of a DOM scan, in the four lists of axe, plus the errors of the rules. */
export interface ScanResults {
  readonly violations: RuleResult[];
  readonly incomplete: RuleResult[];
  readonly passes: RuleResult[];
  readonly inapplicable: RuleResult[];
  readonly errors: readonly RuleError[];
}

/** The options of `scanDom`. */
export interface DomScanOptions {
  /** Restrict the run to these rule ids, with or without the `honeyguide-` prefix. */
  readonly rules?: readonly string[];
}

const MAX_NODE_HTML = 400;
/** The maximum length of a path. A longer chain is cut, and can match more than one element. */
const MAX_CSS_PATH_SEGMENTS = 24;

/** The roots that `scan` accepts. Structural, so jsdom nodes and browser nodes fit. */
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

/** The DOM gives each Document the node type 9. */
function isDocumentNode(node: ScannableNode): node is ScannableNode & Document {
  return node.nodeType === DOCUMENT_NODE;
}

/** The DOM gives each Element the node type 1. The `ownerDocument` stays unchecked. */
function isElementNode(node: ScannableNode): node is ScannableNode & ParentNode {
  return node.nodeType === ELEMENT_NODE;
}

interface Scope {
  readonly document: Document;
  readonly root: ParentNode;
}

/** Resolve and validate the root. A jQuery object, an HTML string or `null` gets a clear error. */
function resolveScope(root: unknown): Scope {
  if (root === undefined || root === null) {
    const globalDocument = typeof document === 'undefined' ? null : document;
    if (globalDocument === null) {
      throw new InvalidArgumentError(
        'scanDom() found no global document. Pass a Document or Element explicitly, ' +
          'for example scanDom(new JSDOM(html).window.document).',
      );
    }
    return { document: globalDocument, root: globalDocument };
  }

  if (!isScannable(root)) {
    throw new InvalidArgumentError(
      'scanDom(root) must be a Document or Element. Received ' +
        `${describeValue(root)}. If you have an HTML string, parse it first ` +
        '(jsdom, Playwright, or the browser DOM).',
      { details: { received: describeValue(root) } },
    );
  }

  if (isDocumentNode(root)) return { document: root, root };
  if (isElementNode(root)) {
    const owner = root.ownerDocument;
    if (owner == null) {
      throw new InvalidArgumentError(
        'scanDom(root) received an Element that is not attached to a Document.',
      );
    }
    return { document: owner, root };
  }
  throw new InvalidArgumentError(
    `scanDom(root) must be a Document or Element, received a node of type ${root.nodeType}.`,
    { details: { nodeType: root.nodeType } },
  );
}

/** Everything `scan` understands. A key outside this list is a caller mistake. */
const KNOWN_SCAN_OPTIONS = ['rules'] as const;

/** Validate `options` and turn it into the set of rules to run. */
function selectRules(options: unknown): readonly Rule[] {
  const parsed = optionsObject(options, 'scanDom(options)');
  // Without this, a misspelled option silently gives the default scan.
  assertKnownKeys(parsed, KNOWN_SCAN_OPTIONS, 'scanDom(options)');

  const requested = parsed['rules'];
  if (requested === undefined) return allRules;

  assertStringArray(requested, 'scanDom(options).rules');
  const known = new Set(allRules.map((rule) => rule.id));
  const wanted = requested.map((id) =>
    id.startsWith(`${HONEYGUIDE_TAG}-`) ? id : `${HONEYGUIDE_TAG}-${id}`,
  );

  const unknown = wanted.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(
      `scanDom(options).rules names unknown rule(s): ${unknown.join(', ')}. ` +
        `Known ids: ${[...known].join(', ')}`,
      { details: { unknown, known: [...known] } },
    );
  }

  const selected = allRules.filter((rule) => wanted.includes(rule.id));
  if (selected.length === 0) {
    throw new InvalidArgumentError('scanDom(options).rules matched no rule.', {
      details: { requested: wanted },
    });
  }
  return selected;
}

/**
 * Scan a Document or Element for agent-accessibility barriers. Synchronous, no network.
 *
 * @throws {InvalidArgumentError} when `root` or `options` is not valid.
 */
export function scan(root?: unknown, options?: unknown): ScanResults {
  const scope = resolveScope(root);
  return runRules(scope.root, selectRules(options));
}

/** Run a set of rules against a resolved scope. Exported for the tests of the engine. */
export function runRules(root: ParentNode, active: readonly Rule[]): ScanResults {
  return withScanMemo(root, () => runEachRule(root, active));
}

function runEachRule(root: ParentNode, active: readonly Rule[]): ScanResults {
  const violations: RuleResult[] = [];
  const incomplete: RuleResult[] = [];
  const passes: RuleResult[] = [];
  const inapplicable: RuleResult[] = [];
  const errors: RuleError[] = [];

  const hidden: HiddenCache = new WeakMap();
  const memo: PathMemo = {
    positions: new WeakMap(),
    singletons: new Map(),
    ids: { built: false, counts: new Map() },
  };
  for (const rule of active) {
    const errorsBefore = errors.length;
    const matched = gatherCandidates(root, rule, { hidden, memo, errors });
    if (matched.length === 0) {
      // A rule that threw on its candidates is in `errors` only: `inapplicable` claims no candidates.
      if (errors.length === errorsBefore) inapplicable.push(ruleResult(rule, [], null));
      continue;
    }

    const buckets: Record<ResultKind, NodeResult[]> = { fail: [], incomplete: [], pass: [] };
    for (const node of matched) {
      const context = new CollectingRuleContext();
      const outcome = runEvaluate(rule, node, context);
      if (!outcome.ok) {
        errors.push({ ruleId: rule.id, target: safeCssPath(node, memo), errorName: outcome.error });
        continue;
      }
      buckets[kindOf(outcome.verdict)].push(serializeNode(context, node, memo));
    }
    if (buckets.fail.length > 0) violations.push(ruleResult(rule, buckets.fail, 'fail'));
    if (buckets.incomplete.length > 0) {
      incomplete.push(ruleResult(rule, buckets.incomplete, 'incomplete'));
    }
    if (buckets.pass.length > 0) passes.push(ruleResult(rule, buckets.pass, 'pass'));
  }

  return { violations, incomplete, passes, inapplicable, errors };
}

function kindOf(verdict: RuleVerdict): ResultKind {
  if (verdict === false) return 'fail';
  if (verdict === undefined) return 'incomplete';
  return 'pass';
}

type Outcome = { readonly ok: true; readonly verdict: RuleVerdict } | ErrorOutcome;
interface ErrorOutcome {
  readonly ok: false;
  readonly error: string;
}

/** A rule that throws gives a recorded error, never a crashed scan. */
function runEvaluate(rule: Rule, node: Element, context: RuleContext): Outcome {
  try {
    return { ok: true, verdict: rule.evaluate.call(context, node) };
  } catch (error) {
    return { ok: false, error: errorName(error) };
  }
}

/** The page can throw any value, and a hostile `name` getter must not escape. */
function errorName(error: unknown): string {
  try {
    const name = isRecord(error) ? error['name'] : undefined;
    return typeof name === 'string' && name !== '' ? name : 'Error';
  } catch {
    return 'Error';
  }
}

/** The state of one scan that `gatherCandidates` reads and writes. */
interface GatherState {
  readonly hidden: HiddenCache;
  readonly memo: PathMemo;
  readonly errors: RuleError[];
}

function gatherCandidates(root: ParentNode, rule: Rule, state: GatherState): Element[] {
  const { errors } = state;
  const found: Element[] = [];
  try {
    // Page-level rules with an `html` selector need the root element itself as a candidate.
    const asElement = root as Element;
    if (typeof asElement.matches === 'function' && asElement.matches(rule.selector)) {
      found.push(asElement);
    }
    for (const node of root.querySelectorAll(rule.selector)) found.push(node);
  } catch (error) {
    // An invalid selector gives no candidates.
    errors.push({ ruleId: rule.id, target: null, errorName: errorName(error) });
    return [];
  }
  // Hidden controls are not barriers, unless the rule includes them.
  const reachable = rule.includeHidden ? found : reachableNodes(rule, found, state);
  if (rule.matches === null) return reachable;
  const kept: Element[] = [];
  let failure: string | null = null;
  for (const node of reachable) {
    const result = safeMatches(rule, node);
    if (result === true) kept.push(node);
    else if (result !== false) failure ??= result.error;
  }
  // One entry for each rule: a broken `matches` usually throws on each node.
  if (failure !== null) errors.push({ ruleId: rule.id, target: null, errorName: failure });
  return kept;
}

/**
 * The candidates in the accessibility tree. A page getter such as `parentElement` can throw: that
 * node gets an error of the rule, and the scan goes on.
 */
function reachableNodes(rule: Rule, found: readonly Element[], state: GatherState): Element[] {
  const reachable: Element[] = [];
  for (const node of found) {
    try {
      if (!isHiddenFromAccessibility(node, state.hidden)) reachable.push(node);
    } catch (error) {
      const target = safeCssPath(node, state.memo);
      state.errors.push({ ruleId: rule.id, target, errorName: errorName(error) });
    }
  }
  return reachable;
}

/** A node on which `matches` throws is dropped from the candidates. */
function safeMatches(rule: Rule, node: Element): boolean | ErrorOutcome {
  try {
    return rule.matches?.(node) === true;
  } catch (error) {
    return { ok: false, error: errorName(error) };
  }
}

/** The `this` of `evaluate`. Arrow properties, so `this.data(...)` works for each call form. */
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

/** The `:nth-of-type` position of each element, computed one time for each parent. */
type PositionCache = WeakMap<Element, Map<Element, number | null>>;

interface PathMemo {
  readonly positions: PositionCache;
  readonly singletons: SingletonCache;
  readonly ids: IdCounts;
}

function serializeNode(context: CollectingRuleContext, node: Element, memo: PathMemo): NodeResult {
  return {
    target: [safeCssPath(node, memo)],
    html: safeMarkup(node),
    data: context.attachedData,
    relatedTargets: context.related.map((related) => safeCssPath(related, memo)),
  };
}

/**
 * The page owns the DOM, so a getter such as `textContent` or `id` can throw. A node that the
 * engine cannot describe gets a fallback, and the scan goes on.
 */
function safeCssPath(node: Element, memo: PathMemo): string {
  try {
    return cssPath(node, memo);
  } catch {
    return fallbackTag(node);
  }
}

function safeMarkup(node: Element): string {
  try {
    return shallowMarkup(node);
  } catch {
    const tag = fallbackTag(node);
    return `<${tag}>...</${tag}>`;
  }
}

/**
 * The local name as a type selector, with its case kept (`foreignObject`) and its other characters
 * escaped (`x-a\.b`). `*` when the page also broke `localName`, or when the value is not an element
 * name, which starts with an ASCII letter.
 */
function fallbackTag(node: Element): string {
  try {
    const tag = node.localName;
    return typeof tag === 'string' && /^[A-Za-z]/.test(tag) ? escapeIdentifier(tag) : '*';
  } catch {
    return '*';
  }
}

/** The start tag of the element. `outerHTML` throws `RangeError` on a deep DOM. */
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
  if (VOID_ELEMENTS.has(tag)) return `<${tag}${attributes}>`.slice(0, MAX_NODE_HTML);
  const inner =
    node.childElementCount > 0 ? `...${node.childElementCount} child element(s)...` : ownText(node);
  return `<${tag}${attributes}>${inner}</${tag}>`.slice(0, MAX_NODE_HTML);
}

/** Only for an element without child elements: `textContent` reads the full subtree. */
function ownText(node: Element): string {
  const text = node.textContent.replace(/\s+/g, ' ').trim();
  return escapeText(text.length > 80 ? `${text.slice(0, 77)}...` : text);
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
 * A CSS path that resolves to this element only: `#id` for a unique id, else a chain of child
 * combinators from a unique ancestor. Unique by construction, so no document query checks it.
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

/** A duplicate id is not a locator: `#dup` on two links sends a consumer to the wrong link. */
function hasUniqueId(element: Element, ids: IdCounts): boolean {
  if (element.id === '') return false;
  if (!ids.built) {
    // One pass for each scan. `getElementById` finds only the first holder.
    for (const holder of element.ownerDocument.querySelectorAll('[id]')) {
      const id = readId(holder);
      if (id !== null) ids.counts.set(id, (ids.counts.get(id) ?? 0) + 1);
    }
    ids.built = true;
  }
  return ids.counts.get(element.id) === 1;
}

/**
 * The `id` of an element, or `null` when a page getter throws. One broken element must not break
 * the targets of all other nodes.
 */
function readId(element: Element): string | null {
  try {
    return element.id;
  } catch {
    return null;
  }
}

interface IdCounts {
  built: boolean;
  readonly counts: Map<string, number>;
}

/** The tag names that occur one time in the document, so a path can stop at `main` or `body`. */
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
 * Escape a string for use as a CSS identifier: `:r0:` (React) and `w-1/2` (Tailwind) throw in
 * `querySelector`.
 *
 * @see https://drafts.csswg.org/cssom/#the-css.escape()-method
 */
function escapeIdentifier(value: string): string {
  const globalCss = (globalThis as { CSS?: { escape?: (value: string) => string } }).CSS;
  if (typeof globalCss?.escape === 'function') return globalCss.escape(value);
  return escapeIdentifierFallback(value);
}

/**
 * `CSS.escape` for runtimes without it, which includes Node. A leading digit needs a hex escape:
 * `#\2col` parses as U+002C and `ol`.
 *
 * @see https://drafts.csswg.org/cssom/#serialize-an-identifier
 */
function escapeIdentifierFallback(value: string): string {
  if (value === '-') return '\\-';
  // `Array.from` splits on code points, so an astral character stays one unit.
  return Array.from(value, (character, index) => escapeCssChar(character, index, value)).join('');
}

function escapeCssChar(character: string, index: number, value: string): string {
  const code = character.codePointAt(0) ?? 0;
  // An identifier cannot hold U+0000. CSSOM replaces it with U+FFFD.
  if (code === 0) return '\uFFFD';
  // The space ends the hex escape, as in `CSS.escape`.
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

/** The characters that an identifier can hold without an escape: `[-_0-9A-Za-z]` and non-ASCII. */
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
    // A tag that occurs one time gets null. The walk goes from sibling to sibling: in jsdom, each
    // step of an iteration over `parent.children` searches all the children.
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
