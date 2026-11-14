/**
 * The browser entry point, bundled to one script (`dist/browser/honeyguide.js`):
 *
 *   await page.addScriptTag({ path: require.resolve('honeyguide/browser-bundle') });
 *   const results = await page.evaluate(() => window.Honeyguide.scanDom(document));
 */

import { scan as engineScan } from './core/engine.js';
import type { DomScanOptions } from './core/engine.js';
import { HONEYGUIDE_TAG } from './define-rule.js';
import type { RuleMeta } from './define-rule.js';
import { meta, metaById, rules } from './registry.js';
import type { EnrichedResults } from './results.js';
import { enrich } from './results.js';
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
  const results = enrich(engineScan(root ?? document, options));
  return {
    url: typeof location === 'undefined' ? '' : location.href,
    violations: flatten(results.violations),
    incomplete: flatten(results.incomplete),
    passes: results.passes.map((finding) => finding.id),
    inapplicable: results.inapplicable.map((finding) => finding.id),
    summary: results.honeyguide,
  };
}

/** Scan a Document or Element. The same as `scanDom` of the Node entry point. */
export function scanDom(root?: Document | Element, options?: DomScanOptions): EnrichedResults {
  return enrich(engineScan(root ?? document, options));
}

/** The metadata of a rule by id, with or without the `honeyguide-` prefix. */
export function getRule(id: string): RuleMeta | null {
  if (typeof id !== 'string') return null;
  return metaById.get(id) ?? metaById.get(`${HONEYGUIDE_TAG}-${id}`) ?? null;
}

/** Register the Honeyguide rules on an axe instance that the page loaded. */
export function configureAxe(axe: { configure(payload: AxeConfigurePayload): void }): void {
  axe.configure(toAxePayload());
}

export { AGENT_IMPACT, HONEYGUIDE_TAG, meta, metaById, rules, toAxePayload };
export type { AgentImpact, AxeConfigurePayload, EnrichedResults, RuleMeta, DomScanOptions };

export { VERSION } from './version.js';
