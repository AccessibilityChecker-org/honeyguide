/**
 * The browser entry point.
 *
 * This module is bundled to a single self-contained script (`dist/browser/honeyguide.js`)
 * that a page can load directly. It exists so that nobody has to serialise rule
 * functions with `toString()` and rebuild them with `new Function` inside a page:
 * that loses every imported helper and every lexical binding a rule depends on,
 * and it is dynamic code compilation for no reason.
 *
 * With a real script the whole integration is two lines:
 *
 *   await page.addScriptTag({ path: require.resolve('honeyguide/browser-bundle') });
 *   const results = await page.evaluate(() => window.Honeyguide.scan(document));
 *
 * The same bundle is what a service should inject; there is no separate
 * per-rule wiring to repeat on the other side.
 */

import { scan as engineScan } from './core/engine.js';
import type { ScanOptions } from './core/engine.js';
import { HONEYGUIDE_TAG } from './define-rule.js';
import type { RuleMeta } from './define-rule.js';
import { meta, metaById, rules } from './registry.js';
import type { EnrichedResults } from './results.js';
import { enrich } from './results.js';
import { AGENT_IMPACT } from './severity.js';
import type { AgentImpact } from './severity.js';
import { toAxePayload } from './adapters/axe.js';
import type { AxeConfigurePayload } from './adapters/axe.js';

/** A finding flattened for transport across a `page.evaluate` boundary. */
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

/**
 * A scan result containing only structured-cloneable values.
 *
 * `page.evaluate` serialises its return value, so handing back the rich result
 * object silently drops anything that will not survive the trip. This shape is
 * explicit about what crosses.
 */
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

/**
 * Scan the page and return only values that survive structured cloning.
 *
 * Use this from `page.evaluate`; use `scan` when you are already running inside
 * the page and want the full result object.
 */
export function scanSerializable(
  root?: Document | Element,
  options?: ScanOptions,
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

/** Scan a Document or Element. Identical to the Node entry point's `scan`. */
export function scan(root?: Document | Element, options?: ScanOptions): EnrichedResults {
  return enrich(engineScan(root ?? document, options));
}

/** A rule's metadata by id, with or without the `honeyguide-` prefix. */
export function getRule(id: string): RuleMeta | null {
  if (typeof id !== 'string') return null;
  return metaById.get(id) ?? metaById.get(`${HONEYGUIDE_TAG}-${id}`) ?? null;
}

/**
 * Register Honeyguide's rules on an axe instance that is already loaded in the
 * page. The rules are real functions here, not rebuilt strings.
 */
export function configureAxe(axe: { configure(payload: AxeConfigurePayload): void }): void {
  axe.configure(toAxePayload());
}

export { AGENT_IMPACT, HONEYGUIDE_TAG, meta, metaById, rules, toAxePayload };
export type { AgentImpact, AxeConfigurePayload, EnrichedResults, RuleMeta, ScanOptions };

/** The version this bundle was built from, substituted at build time. */
export const VERSION: string = __HONEYGUIDE_VERSION__;
