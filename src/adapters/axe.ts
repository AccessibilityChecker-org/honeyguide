/**
 * Optional axe-core adapter: an alternative front end for Honeyguide's rules,
 * for teams already running axe. It converts the engine-neutral rule
 * descriptors into axe rule and check objects and registers them.
 *
 *   import axe from 'axe-core';
 *   import { run } from 'honeyguide/axe';
 *   const results = await run(axe);
 *
 * The standalone engine needs none of this. axe-core is an optional peer
 * dependency and is never bundled, forked or modified.
 *
 * The axe surface used here is declared structurally rather than imported, so
 * the adapter depends on neither axe-core nor its type package. Declared, not
 * widened to `unknown`: a caller reading `toAxePayload()` should be able to see
 * the shape it produces, and the compiler should catch a field renamed on one
 * side and not the other.
 */

import { InvalidArgumentError } from '../errors.js';
import type { Rule, RuleContext, RuleOptions, RuleVerdict } from '../define-rule.js';
import { HONEYGUIDE_TAG } from '../define-rule.js';
import { rules } from '../registry.js';
import type { EnrichedResults } from '../results.js';
import { enrich } from '../results.js';
import type { AxeImpact } from '../severity.js';
import { isRecord } from '../validate.js';

// ---------------------------------------------------------------------------
// The slice of axe-core's surface this adapter produces and consumes
// ---------------------------------------------------------------------------

/** A check's messages, as axe renders them. */
export interface AxeCheckMessages {
  readonly pass: string;
  readonly fail: string;
  readonly incomplete: string;
}

/** An axe check: the function that decides a single node's verdict. */
export interface AxeCheck {
  readonly id: string;
  readonly evaluate: (this: RuleContext, node: Element, options: RuleOptions) => RuleVerdict;
  readonly options: RuleOptions;
  readonly metadata: {
    readonly impact: AxeImpact;
    readonly messages: AxeCheckMessages;
  };
}

/** An axe rule: what to select, and which checks decide it. */
export interface AxeRule {
  readonly id: string;
  readonly selector: string;
  readonly matches: ((node: Element) => boolean) | undefined;
  readonly enabled: boolean;
  readonly tags: readonly string[];
  readonly metadata: {
    readonly description: string;
    readonly help: string;
    readonly helpUrl: string;
  };
  readonly all: readonly string[];
  readonly any: readonly string[];
  readonly none: readonly string[];
}

/** What `axe.configure` is given. */
export interface AxeConfigurePayload {
  readonly rules: readonly AxeRule[];
  readonly checks: readonly AxeCheck[];
}

/** The `runOnly` filter axe accepts. */
export interface AxeRunOnly {
  readonly type: 'tag' | 'rule' | 'rules' | 'tags';
  readonly values: readonly string[];
}

export interface AxeRunOptions {
  readonly runOnly?: AxeRunOnly;
  readonly rules?: Readonly<Record<string, { readonly enabled: boolean }>>;
  readonly resultTypes?: readonly ('violations' | 'incomplete' | 'passes' | 'inapplicable')[];
  readonly reporter?: string;
  readonly elementRef?: boolean;
  readonly iframes?: boolean;
}

/** What axe may be pointed at: a document, an element, or a selector context. */
export type AxeContext =
  | Document
  | Element
  | string
  | { readonly include?: unknown; readonly exclude?: unknown };

/**
 * What `axe.run` resolves to, as axe produces it.
 *
 * Deliberately not `RuleResult`: raw axe findings carry no `honeyguide` block
 * and nest per-check data under `node.any[]`, so typing them as enriched
 * results promised fields that were not there and conflicted with axe-core's
 * own declarations. `run()` below is what turns these into `EnrichedResults`.
 */
export interface AxeRawResults {
  readonly violations: readonly unknown[];
  readonly incomplete: readonly unknown[];
  readonly passes: readonly unknown[];
  readonly inapplicable: readonly unknown[];
}

/** @deprecated Renamed `AxeRawResults`; it never held enriched results. */
export type AxeResults = AxeRawResults;

/** The two axe methods this adapter calls. */
export interface AxeLike {
  configure(payload: AxeConfigurePayload): void;
  run(context?: AxeContext, options?: AxeRunOptions): Promise<AxeRawResults>;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

function assertAxe(candidate: unknown): asserts candidate is AxeLike {
  if (
    !isRecord(candidate) ||
    typeof candidate['configure'] !== 'function' ||
    typeof candidate['run'] !== 'function'
  ) {
    throw new InvalidArgumentError(
      'pass your axe-core instance, for example `import axe from "axe-core"`. ' +
        'The value given has no configure()/run().',
    );
  }
}

function toAxeCheck(rule: Rule): AxeCheck {
  return {
    id: `${rule.id}-check`,
    evaluate: rule.evaluate,
    options: { ...rule.options },
    metadata: { impact: rule.axeImpact, messages: { ...rule.messages } },
  };
}

function toAxeRule(rule: Rule, checkId: string): AxeRule {
  return {
    id: rule.id,
    selector: rule.selector,
    matches: rule.matches ?? undefined,
    enabled: rule.enabled,
    tags: [...rule.tags],
    metadata: { description: rule.description, help: rule.help, helpUrl: rule.helpUrl },
    all: [],
    any: [checkId],
    none: [],
  };
}

/**
 * The `axe.configure` payload. Fresh copies each call, so re-registering is safe.
 */
export function toAxePayload(): AxeConfigurePayload {
  const axeChecks: AxeCheck[] = [];
  const axeRules: AxeRule[] = [];
  for (const rule of rules) {
    const check = toAxeCheck(rule);
    axeChecks.push(check);
    axeRules.push(toAxeRule(rule, check.id));
  }
  return { rules: axeRules, checks: axeChecks };
}

/**
 * Register Honeyguide's rules on an axe instance.
 *
 * `axe.configure` is global to that instance and may reset its reporter and
 * locale, so configure Honeyguide first and apply your own axe settings after.
 *
 * @throws {InvalidArgumentError} when the argument is not an axe instance.
 */
export function configure<T>(axe: T): T & AxeLike {
  assertAxe(axe);
  axe.configure(toAxePayload());
  // The caller keeps their own instance type -- axe-core's, if that is what
  // they passed -- with only the two methods this adapter needs asserted.
  return axe;
}

/**
 * Register, run ONLY Honeyguide's rules unless told otherwise, and enrich the results.
 *
 * @throws {InvalidArgumentError} when the argument is not an axe instance, or
 *         when axe resolves to something that is not a results object.
 */
export async function run(
  axe: unknown,
  context?: AxeContext,
  options: AxeRunOptions = {},
): Promise<EnrichedResults> {
  const instance = configure(axe);
  const target = context ?? (typeof document === 'undefined' ? undefined : document);
  const runOptions: AxeRunOptions = {
    ...options,
    runOnly: options.runOnly ?? { type: 'tag', values: [HONEYGUIDE_TAG] },
  };
  const results: unknown = await instance.run(target, runOptions);
  if (!isRecord(results)) {
    throw new InvalidArgumentError('axe.run() did not return a results object');
  }
  return enrich(normaliseAxeResults(results));
}

/**
 * Lift axe's per-check node data into the shape Honeyguide's results use.
 *
 * axe nests what a check recorded under `node.any[].data` and `node.any[].message`,
 * while Honeyguide's own engine puts them on the node. Without this the adapter
 * silently returns findings with no `data`, so every `{{token}}` in a message
 * has nothing to interpolate and anything reading `node.data` gets nothing.
 */
function normaliseAxeResults(results: Record<string, unknown>): Record<string, unknown> {
  const buckets = ['violations', 'incomplete', 'passes', 'inapplicable'] as const;
  const normalised: Record<string, unknown> = { ...results };
  for (const bucket of buckets) {
    const findings = results[bucket];
    if (!Array.isArray(findings)) continue;
    normalised[bucket] = findings.map((finding) => normaliseFinding(finding));
  }
  return normalised;
}

function normaliseFinding(finding: unknown): unknown {
  if (!isRecord(finding)) return finding;
  const nodes = finding['nodes'];
  if (!Array.isArray(nodes)) return finding;
  return { ...finding, nodes: nodes.map((node) => normaliseNode(node)) };
}

function normaliseNode(node: unknown): unknown {
  if (!isRecord(node)) return node;
  if (node['data'] != null && node['message'] != null) return node;

  // A Honeyguide rule contributes exactly one check, registered under `any`.
  const checkResults = [node['any'], node['all'], node['none']]
    .filter((group): group is unknown[] => Array.isArray(group))
    .flat()
    .filter(isRecord);
  const withData = checkResults.find((check) => check['data'] != null);
  const withMessage = checkResults.find((check) => typeof check['message'] === 'string');

  return {
    ...node,
    data: node['data'] ?? withData?.['data'] ?? null,
    ...(node['message'] === undefined && withMessage !== undefined
      ? { message: withMessage['message'] }
      : {}),
  };
}
