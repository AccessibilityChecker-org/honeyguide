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
 */

import { InvalidArgumentError } from '../errors.js';
import { HONEYGUIDE_TAG } from '../define-rule.js';
import { rules } from '../registry.js';
import type { EnrichedResults } from '../results.js';
import { enrich } from '../results.js';
import { isRecord } from '../validate.js';

/**
 * The slice of axe-core's surface this adapter uses. Typed structurally so the
 * adapter neither imports axe-core nor depends on its type package.
 */
export interface AxeLike {
  configure(payload: unknown): void;
  run(context?: unknown, options?: unknown): Promise<unknown>;
}

export interface AxeRunOptions {
  readonly runOnly?: unknown;
  readonly [key: string]: unknown;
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

/**
 * The `axe.configure` payload. Fresh copies each call, so re-registering is safe.
 */
export function toAxePayload(): { rules: unknown[]; checks: unknown[] } {
  const axeChecks: unknown[] = [];
  const axeRules: unknown[] = [];
  for (const rule of rules) {
    const checkId = `${rule.id}-check`;
    axeChecks.push({
      id: checkId,
      evaluate: rule.evaluate,
      options: { ...rule.options },
      metadata: { impact: rule.axeImpact, messages: { ...rule.messages } },
    });
    axeRules.push({
      id: rule.id,
      selector: rule.selector,
      matches: rule.matches ?? undefined,
      enabled: rule.enabled,
      tags: [...rule.tags],
      metadata: { description: rule.description, help: rule.help, helpUrl: rule.helpUrl },
      all: [],
      any: [checkId],
      none: [],
    });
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
export function configure(axe: unknown): AxeLike {
  assertAxe(axe);
  axe.configure(toAxePayload());
  return axe;
}

/** Register, run ONLY Honeyguide's rules unless told otherwise, and enrich the results. */
export async function run(
  axe: unknown,
  context?: unknown,
  options: AxeRunOptions = {},
): Promise<EnrichedResults> {
  const instance = configure(axe);
  const target = context ?? (typeof document === 'undefined' ? undefined : document);
  const runOptions: AxeRunOptions = {
    ...options,
    runOnly: options.runOnly ?? { type: 'tag', values: [HONEYGUIDE_TAG] },
  };
  const results = await instance.run(target, runOptions);
  if (!isRecord(results)) {
    throw new InvalidArgumentError('axe.run() did not return a results object');
  }
  return enrich(results);
}
