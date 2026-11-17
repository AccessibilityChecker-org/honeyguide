/**
 * The browser entry point, bundled to one script (`dist/browser/honeyguide.js`):
 *
 *   await page.addScriptTag({ path: require.resolve('honeyguide/browser-bundle') });
 *   const results = await page.evaluate(() => window.Honeyguide.scanDom(document));
 */

import type { DomScanOptions, RuleError } from './core/engine.js';
import { HONEYGUIDE_TAG } from './define-rule.js';
import type { RuleMeta } from './define-rule.js';
import { getRule, scanDom } from './index.js';
import { meta, metaById, rules } from './registry.js';
import type { EnrichedResults } from './results.js';
import { AGENT_IMPACT } from './severity.js';
import type { AgentImpact } from './severity.js';
import { toAxePayload } from './adapters/axe.js';
import type { AxeConfigurePayload } from './adapters/axe.js';

/** A finding with only the values that pass a `page.evaluate` boundary. */
export interface SerializableFinding {
  readonly id: string;
  readonly agentImpact: AgentImpact | null;
  readonly help: string;
  readonly helpUrl: string;
  readonly remediation: string | null;
  readonly nodes: readonly {
    readonly target: readonly string[];
    readonly html: string;
    readonly message: string | undefined;
  }[];
}

/** A scan result with only values that structured cloning keeps. */
export interface SerializableResults {
  readonly url: string;
  readonly violations: readonly SerializableFinding[];
  readonly incomplete: readonly SerializableFinding[];
  readonly passes: readonly string[];
  readonly inapplicable: readonly string[];
  /** The rules that threw during the scan. */
  readonly errors: readonly RuleError[];
  readonly summary: EnrichedResults['honeyguide'];
}

function flatten(findings: EnrichedResults['violations']): SerializableFinding[] {
  return findings.map((finding) => ({
    id: finding.id,
    agentImpact: finding.honeyguide.agentImpact,
    help: finding.help,
    helpUrl: finding.helpUrl,
    remediation: finding.honeyguide.remediation,
    nodes: finding.nodes.map((node) => ({
      target: node.target,
      html: node.html,
      message: node.message,
    })),
  }));
}

/** Scan the page and return only values that structured cloning keeps, for `page.evaluate`. */
export function scanSerializable(
  root?: Document | Element,
  options?: DomScanOptions,
): SerializableResults {
  const results = scanDom(root, options);
  return {
    url: typeof location === 'undefined' ? '' : location.href,
    violations: flatten(results.violations),
    incomplete: flatten(results.incomplete),
    passes: results.passes.map((finding) => finding.id),
    inapplicable: results.inapplicable.map((finding) => finding.id),
    errors: results.errors,
    summary: results.honeyguide,
  };
}

/** Register the Honeyguide rules on an axe instance that the page loaded. */
export function configureAxe(axe: { configure(payload: AxeConfigurePayload): void }): void {
  axe.configure(toAxePayload());
}

export { AGENT_IMPACT, HONEYGUIDE_TAG, getRule, meta, metaById, rules, scanDom, toAxePayload };
export type { AgentImpact, AxeConfigurePayload, EnrichedResults, RuleError, RuleMeta };
export type { DomScanOptions };
export type { EnrichedNodeResult } from './core/engine.js';
export type { EnrichedFinding, EnrichedFindingMeta } from './results.js';

export { VERSION } from './version.js';
