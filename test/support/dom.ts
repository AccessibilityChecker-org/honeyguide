/**
 * Test harness for the standalone DOM engine: build a jsdom document from an
 * HTML string and scan it. No axe and no global juggling; the engine only needs
 * a Document. The axe adapter has its own integration test.
 */

import { JSDOM } from 'jsdom';

import { scan as honeyguideScan } from '../../src/index.js';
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
    return honeyguideScan(
      dom.window.document as unknown as Document,
      options.only === undefined ? {} : { rules: [options.only] },
    );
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

export function violatingNodes(
  results: EnrichedResults,
  ruleId: string,
): readonly { target: readonly string[] }[] {
  return results.violations.find((finding) => finding.id === qualify(ruleId))?.nodes ?? [];
}
