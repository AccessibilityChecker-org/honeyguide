/**
 * The optional axe-core adapter: another front end for the rules, for teams that run axe.
 *
 *   import axe from 'axe-core';
 *   import { run } from 'honeyguide/axe';
 *   const results = await run(axe);
 *
 * The adapter declares the axe surface that it uses as structural types, so it imports neither
 * axe-core nor its types.
 */

import { InvalidArgumentError } from '../errors.js';
import type { Rule, RuleContext, RuleVerdict } from '../define-rule.js';
import { HONEYGUIDE_TAG } from '../define-rule.js';
import { rules } from '../registry.js';
import type { EnrichedResults } from '../results.js';
import { enrich } from '../results.js';
import type { AxeImpact } from '../severity.js';
import { isRecord } from '../validate.js';

/** The messages of a check, in the format of axe. */
export interface AxeCheckMessages {
  readonly pass: string;
  readonly fail: string;
  readonly incomplete: string;
}

/** An axe check: the function that decides the result of one node. */
export interface AxeCheck {
  readonly id: string;
  readonly evaluate: (this: RuleContext, node: Element) => RuleVerdict;
  readonly metadata: {
    readonly impact: AxeImpact;
    readonly messages: AxeCheckMessages;
  };
}

/** An axe rule: the selector, and the checks that decide the result. */
export interface AxeRule {
  readonly id: string;
  readonly selector: string;
  readonly matches: ((node: Element) => boolean) | undefined;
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

/** The argument of `axe.configure`. */
export interface AxeConfigurePayload {
  readonly rules: readonly AxeRule[];
  readonly checks: readonly AxeCheck[];
}

/** The `runOnly` filter that axe accepts. */
export interface AxeRunOnly {
  readonly type: 'tag' | 'rule' | 'rules' | 'tags';
  readonly values: readonly string[];
}

/** The options of `run`. */
export interface AxeRunOptions {
  readonly runOnly?: AxeRunOnly;
  readonly rules?: Readonly<Record<string, { readonly enabled: boolean }>>;
  readonly resultTypes?: readonly ('violations' | 'incomplete' | 'passes' | 'inapplicable')[];
  readonly reporter?: string;
  readonly elementRef?: boolean;
  readonly iframes?: boolean;
}

/** The context that axe accepts: a document, an element, or a selector context. */
export type AxeContext =
  | Document
  | Element
  | string
  | { readonly include?: unknown; readonly exclude?: unknown };

/** The result of `axe.run`, with no `honeyguide` block. `run()` makes `EnrichedResults` from it. */
export interface AxeRawResults {
  readonly violations: readonly unknown[];
  readonly incomplete: readonly unknown[];
  readonly passes: readonly unknown[];
  readonly inapplicable: readonly unknown[];
}

/** @deprecated Use `AxeRawResults`. */
export type AxeResults = AxeRawResults;

/** The two axe methods this adapter calls. */
export interface AxeLike {
  configure(payload: AxeConfigurePayload): void;
  run(context?: AxeContext, options?: AxeRunOptions): Promise<AxeRawResults>;
}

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
    metadata: { impact: rule.axeImpact, messages: { ...rule.messages } },
  };
}

function toAxeRule(rule: Rule, checkId: string): AxeRule {
  return {
    id: rule.id,
    selector: rule.selector,
    matches: rule.matches ?? undefined,
    tags: [...rule.tags],
    metadata: { description: rule.description, help: rule.help, helpUrl: rule.helpUrl },
    all: [],
    any: [checkId],
    none: [],
  };
}

/** The `axe.configure` payload. Each call makes new copies, so a second registration is safe. */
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
 * Register the Honeyguide rules on an axe instance. `axe.configure` can reset the reporter and the
 * locale, so apply your own axe settings after this call.
 *
 * @throws {InvalidArgumentError} when the argument is not an axe instance.
 */
export function configure<T>(axe: T): T & AxeLike {
  assertAxe(axe);
  axe.configure(toAxePayload());
  // The caller keeps the type of its own instance.
  return axe;
}

/**
 * Register the rules, run only the Honeyguide rules by default, and enrich the results.
 *
 * @throws {InvalidArgumentError} when the argument is not an axe instance, or when axe resolves to
 * a value that is not a results object.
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

/** Move the check data of each axe node from `node.any[]` to the node, for `{{token}}` values. */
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

  // A Honeyguide rule has exactly one check, registered under `any`.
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
