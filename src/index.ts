/**
 * Honeyguide tests whether a browser agent can perceive and operate a web page.
 *
 *   import { scanDom } from 'honeyguide';
 *   const results = scanDom(document);   // synchronous, no network
 *
 * The site-level readiness audit makes network requests, so it is a separate entry point:
 * `import { checkReadiness } from 'honeyguide/readiness'`.
 */

import { scan as engineScan } from './core/engine.js';
import type { DomScanOptions, ScanResults } from './core/engine.js';
import { HONEYGUIDE_TAG } from './define-rule.js';
import type { RuleMeta } from './define-rule.js';
import { meta, metaById, rules } from './registry.js';
import type { EnrichedResults } from './results.js';
import { enrich } from './results.js';
import { AGENT_IMPACT } from './severity.js';

export { AGENT_IMPACT, HONEYGUIDE_TAG, enrich, meta, metaById, rules };
export type { EnrichedResults, RuleMeta, DomScanOptions, ScanResults };
export type { AgentImpact, AxeImpact } from './severity.js';
export type {
  EnrichedNodeResult,
  HoneyguideFindingMeta,
  NodeResult,
  RuleError,
  RuleResult,
} from './core/engine.js';
export type { Rule, RuleContext, RuleData, RuleMessages, RuleVerdict } from './define-rule.js';
export type {
  EnrichableResults,
  EnrichedFinding,
  EnrichedFindingMeta,
  ImpactTally,
  ResultsSummary,
} from './results.js';
export {
  AbortedError,
  BudgetExceededError,
  DeadlineExceededError,
  HoneyguideError,
  InvalidArgumentError,
  TargetBlockedError,
  TargetUnreachableError,
  UnsupportedEnvironmentError,
  UrlRefusedError,
  isHoneyguideError,
  type HoneyguideErrorCode,
  type HoneyguideErrorOptions,
} from './errors.js';

/**
 * Scan a Document or Element for agent-accessibility barriers. Synchronous, with no side effects.
 *
 * @param root    a Document or Element. Defaults to the global `document`.
 * @param options `{ rules }` restricts the run to those rule ids.
 * @throws {InvalidArgumentError} when `root` or `options` is not valid.
 */
export function scanDom(root?: Document | Element, options?: DomScanOptions): EnrichedResults {
  return enrich(engineScan(root, options));
}

/** The metadata of a rule by id, with or without the `honeyguide-` prefix. */
export function getRule(id: string): RuleMeta | null {
  if (typeof id !== 'string') return null;
  return metaById.get(id) ?? metaById.get(`${HONEYGUIDE_TAG}-${id}`) ?? null;
}
