/**
 * The DOM rules give the same findings in jsdom as in a browser.
 *
 * `honeyguide --dom` reads a page with jsdom, and the rules say what a browser
 * user or a browser agent meets. A finding that only jsdom gives is false for
 * that user. The suite has no browser, so each document here carries the
 * findings that Chrome gave for it: `npm run record:browser-findings` writes
 * them, and the `reference` field of the fixture names the Chrome version.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'vitest';

import { JSDOM } from 'jsdom';

import { scanDom } from '../../src/index.js';
import type { EnrichedResults } from '../../src/results.js';

interface BrowserFindings {
  readonly documents: readonly {
    readonly name: string;
    readonly html: string;
    readonly findings: readonly string[];
  }[];
}

const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'browser-findings.json'), 'utf8'),
) as BrowserFindings;

/** The same strings that `scripts/record-browser-findings.mjs` builds in the page. */
function findingsOf(results: EnrichedResults): string[] {
  const list = (kind: string, findings: EnrichedResults['violations']): string[] =>
    findings.flatMap((finding) =>
      finding.nodes.map((node) =>
        [finding.id.replace('honeyguide-', ''), kind, node.target[0]].join(' '),
      ),
    );
  return [
    ...list('violation', results.violations),
    ...list('incomplete', results.incomplete),
  ].sort();
}

describe('jsdom gives the findings that Chrome gave', () => {
  for (const document of fixture.documents) {
    it(document.name, () => {
      // The same construction as the `--dom` flag of the CLI.
      const dom = new JSDOM(document.html, { url: 'https://shop.example/' });
      try {
        assert.deepEqual(findingsOf(scanDom(dom.window.document)), document.findings);
      } finally {
        dom.window.close();
      }
    });
  }
});
