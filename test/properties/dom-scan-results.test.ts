/**
 * The findings of the DOM scan, recorded for a corpus of documents.
 *
 * A change that makes a rule or the engine cheaper must not change one
 * finding: not the element, not the order, not the data, not the message. The
 * recorded file is the specification. Update it (`vitest run -u`) only for a
 * change that is meant to alter a finding.
 *
 * The file holds the findings of each written document in full. For a
 * seeded document it holds a digest of the same lines, because the full
 * text of those is large. To read the findings behind a digest, print
 * `render(...)` for that document on both versions of the code.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { scanDom } from '../../src/index.js';
import type { EnrichedResults } from '../../src/results.js';
import { DOM_CORPUS } from '../support/dom-corpus.js';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');
const BUCKETS = ['violations', 'incomplete', 'passes', 'inapplicable'] as const;

function scanPage(html: string): EnrichedResults {
  const dom = new JSDOM(html, { pretendToBeVisual: true });
  try {
    return scanDom(dom.window.document);
  } finally {
    dom.window.close();
  }
}

/** One line per finding, in the order of the result. */
function render(results: EnrichedResults): string[] {
  const lines: string[] = [];
  for (const bucket of BUCKETS) {
    for (const finding of results[bucket]) {
      lines.push(`${bucket} ${finding.id}`);
      for (const node of finding.nodes) {
        lines.push(
          `  ${node.target.join(' ')} | ${node.html} | ${JSON.stringify(node.data)} | ` +
            `${node.message ?? ''} | ${node.relatedTargets.join(' ')}`.trimEnd(),
        );
      }
    }
  }
  return lines;
}

function digest(lines: readonly string[]): string {
  return `${lines.length} lines, sha256 ${createHash('sha256').update(lines.join('\n')).digest('hex')}`;
}

describe('property: the DOM scan reports the recorded findings', () => {
  it('for each document of the corpus and each page fixture', async () => {
    const recorded: string[] = [];
    for (const { what, body, seeded } of DOM_CORPUS) {
      const lines = render(scanPage(`<!doctype html><html lang="en"><body>${body}</body></html>`));
      recorded.push(`## ${what}`, ...(seeded ? [digest(lines)] : lines));
    }
    for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith('.html'))) {
      recorded.push(`## ${file}`, ...render(scanPage(readFileSync(join(FIXTURES, file), 'utf8'))));
    }
    await expect(`${recorded.join('\n')}\n`).toMatchFileSnapshot(
      join(FIXTURES, 'dom-scan-results.txt'),
    );
  });
});
