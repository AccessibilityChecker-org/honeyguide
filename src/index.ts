/**
 * Honeyguide: an engine for AI-agent accessibility.
 *
 * Honeyguide tests whether an autonomous browser agent can perceive and operate
 * a web page. It ships its own scanning engine -- whose one dependency is
 * dom-accessibility-api, for accessible names -- and, optionally, an adapter
 * for teams already running axe-core.
 *
 *   import { scanDom } from 'honeyguide';
 *   const results = scanDom(document);   // synchronous, no network
 *   console.log(results.honeyguide.worstAgentImpact, results.violations);
 *
 * The site-level readiness audit is a separate entry point, because unlike this
 * one it makes network requests: `import { checkReadiness } from
 * 'honeyguide/readiness'`.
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
export type { NodeResult, RuleResult } from './core/engine.js';
export type { Rule, RuleContext, RuleData, RuleVerdict } from './define-rule.js';
export type { ImpactTally, ResultsSummary } from './results.js';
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
 * Scan a Document or Element for agent-accessibility barriers.
 *
 * Synchronous and side-effect free. Returns violations, needs-review findings,
 * passes and inapplicable rules, plus a `honeyguide` summary.
 *
 * @param root    a Document or Element. Defaults to the global `document`.
 * @param options `{ rules }` to restrict the run to specific rule ids.
 * @throws {InvalidArgumentError} when `root` is not a Document or Element, or
 *         `options` is malformed.
 */
export function scanDom(root?: Document | Element, options?: DomScanOptions): EnrichedResults {
  return enrich(engineScan(root, options));
}

/** A rule's metadata by id, with or without the `honeyguide-` prefix. */
export function getRule(id: string): RuleMeta | null {
  if (typeof id !== 'string') return null;
  return metaById.get(id) ?? metaById.get(`${HONEYGUIDE_TAG}-${id}`) ?? null;
}
