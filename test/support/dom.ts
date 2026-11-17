/**
 * Test harness for the standalone DOM engine: build a jsdom document from an
 * HTML string and scan it. No axe and no global juggling; the engine only needs
 * a Document. The axe adapter has its own integration test.
 */

import assert from 'node:assert/strict';

import { JSDOM } from 'jsdom';

import { scanDom } from '../../src/index.js';
import type { EnrichedResults } from '../../src/results.js';

export interface ScanFixtureOptions {
  /** Restrict the run to one rule, so page-level rules do not bleed in. */
  readonly only?: string;
}

export function scanHtml(html: string, options: ScanFixtureOptions = {}): EnrichedResults {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    pretendToBeVisual: true,
  });
  try {
    const results = scanDom(
      dom.window.document,
      options.only === undefined ? {} : { rules: [options.only] },
    );
    // A rule that throws on a fixture is a bug of the rule, not a page that needs review.
    assert.deepEqual(results.errors, [], 'a rule threw on the fixture');
    return results;
  } finally {
    dom.window.close();
  }
}

function qualify(ruleId: string): string {
  return ruleId.startsWith('honeyguide-') ? ruleId : `honeyguide-${ruleId}`;
}

export function violated(results: EnrichedResults, ruleId: string): boolean {
  return results.violations.some((finding) => finding.id === qualify(ruleId));
}

export function needsReview(results: EnrichedResults, ruleId: string): boolean {
  return results.incomplete.some((finding) => finding.id === qualify(ruleId));
}

/** The outcome groups of a scan, in the order of the report. */
const OUTCOMES = ['violations', 'incomplete', 'passes', 'inapplicable'] as const;

/**
 * Each outcome group that holds the rule. "No violation" is also true for a
 * rule that reports the wrong outcome, so a test of a pass names the group.
 */
export function outcomesOf(
  results: EnrichedResults,
  ruleId: string,
): readonly (typeof OUTCOMES)[number][] {
  return OUTCOMES.filter((outcome) =>
    results[outcome].some((finding) => finding.id === qualify(ruleId)),
  );
}

export function violatingNodes(
  results: EnrichedResults,
  ruleId: string,
): readonly { target: readonly string[] }[] {
  return results.violations.find((finding) => finding.id === qualify(ruleId))?.nodes ?? [];
}
