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
import { rules as allRules } from '../registry.js';
import type { AgentImpact, AxeImpact } from '../severity.js';
import { assertStringArray, isRecord, optionsObject } from '../validate.js';

export type ResultKind = 'pass' | 'fail' | 'incomplete';

export interface NodeResult {
  /** A short, human-readable CSS path to the offending node. */
  readonly target: readonly string[];
  /** The node's outer HTML, truncated. */
  readonly html: string;
  readonly data: RuleData | null;
  /** The rule's message for this outcome, with `{{token}}` values filled in. */
  readonly message?: string;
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
const MAX_CSS_PATH_DEPTH = 4;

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
function selectRules(options: unknown): readonly Rule[] {
  const parsed = optionsObject(options, 'scan(options)');
  const requested = parsed['rules'];
  if (requested === undefined) return allRules.filter((rule) => rule.enabled);

  assertStringArray(requested, 'scan(options).rules');
  const wanted = new Set(
    requested.map((id) => (id.startsWith(`${HONEYGUIDE_TAG}-`) ? id : `${HONEYGUIDE_TAG}-${id}`)),
  );
  const selected = allRules.filter((rule) => rule.enabled && wanted.has(rule.id));
  if (selected.length === 0) {
    throw new InvalidArgumentError(
      `scan(options).rules matched no known rule. Known ids: ${allRules.map((rule) => rule.id).join(', ')}`,
      { details: { requested: [...wanted] } },
    );
  }
  return selected;
}

/**
 * Scan a Document or Element for agent-accessibility barriers. Synchronous, no
 * network, no dependencies.
 *
 * @throws {InvalidArgumentError} when `root` or `options` are not usable.
 */
export function scan(root?: unknown, options?: unknown): ScanResults {
  const scope = resolveScope(root);
  const active = selectRules(options);

  const violations: RuleResult[] = [];
  const incomplete: RuleResult[] = [];
  const passes: RuleResult[] = [];
  const inapplicable: RuleResult[] = [];

  for (const rule of active) {
    const matched = gatherCandidates(scope.root, rule);
    if (matched.length === 0) {
      inapplicable.push(ruleResult(rule, [], null));
      continue;
    }

    const buckets: Record<ResultKind, NodeResult[]> = { fail: [], incomplete: [], pass: [] };
    for (const node of matched) {
      const context = new CollectingRuleContext();
      const verdict = runEvaluate(rule, node, context);
      buckets[kindOf(verdict)].push(serializeNode(node, context.attachedData));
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

function gatherCandidates(root: ParentNode, rule: Rule): Element[] {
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
  if (rule.matches === null) return found;
  return found.filter((node) => safeMatches(rule, node));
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

function serializeNode(node: Element, data: RuleData | null): NodeResult {
  return {
    target: [cssPath(node)],
    html: (node.outerHTML || '').slice(0, MAX_NODE_HTML),
    data,
  };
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
      ...(kind === null ? {} : { message: formatMessage(rule.messages[kind], node.data ?? {}) }),
    })),
  };
}

/** A short, readable CSS path: `#id`, or `tag.class:nth-of-type(n)` chains. */
function cssPath(node: Element): string {
  if (node.id !== '') return `#${node.id}`;
  const parts: string[] = [];
  let current: Element | null = node;
  let depth = 0;
  while (current !== null && depth < MAX_CSS_PATH_DEPTH) {
    if (current.id !== '') {
      parts.unshift(`#${current.id}`);
      break;
    }
    parts.unshift(describeElement(current));
    current = current.parentElement;
    depth += 1;
  }
  return parts.join(' > ');
}

function describeElement(element: Element): string {
  let selector = element.tagName.toLowerCase();
  const firstClass = (element.getAttribute('class') ?? '')
    .trim()
    .split(/\s+/)
    .find((name) => name !== '');
  if (firstClass !== undefined) selector += `.${firstClass}`;
  const parent = element.parentElement;
  if (parent !== null) {
    const siblings = [...parent.children].filter((child) => child.tagName === element.tagName);
    if (siblings.length > 1) selector += `:nth-of-type(${siblings.indexOf(element) + 1})`;
  }
  return selector;
}
