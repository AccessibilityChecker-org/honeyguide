/**
 * Each regular expression in `src/`, tested for catastrophic backtracking.
 *
 * The usual fault is a quantifier that can match the delimiter that limits it. A test of each
 * pattern covers a new pattern from the moment that it exists.
 *
 * The Oxc parser reads the patterns from the source, because a regular expression cannot find regex
 * literals reliably.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'vitest';
import { Visitor, parseSync } from 'oxc-parser';

import { assertLinearCost } from '../support/cost.js';

/**
 * The size of the large input for each pattern. A quadratic pattern then
 * costs seconds, so a failure still returns, and a linear pattern costs less
 * than a millisecond.
 */
const STRESS_CHARS = 50_000;

interface FoundPattern {
  readonly file: string;
  readonly line: number;
  readonly source: string;
  readonly regex: RegExp;
}

/** A test file in `src/` is not part of the package, and its patterns read no remote text. */
const NOT_SHIPPED = ['.d.ts', '.test.ts'];

function sourceFiles(root: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    const isShipped = !NOT_SHIPPED.some((end) => entry.name.endsWith(end));
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts') && isShipped) found.push(path);
  }
  return found.sort();
}

function collectPatterns(repoRoot: string): FoundPattern[] {
  const patterns: FoundPattern[] = [];

  for (const file of sourceFiles(join(repoRoot, 'src'))) {
    const text = readFileSync(file, 'utf8');
    const parsed = parseSync(file, text);
    new Visitor({
      Literal(node) {
        if (!('regex' in node) || node.raw === null) return;
        const compiled = compile(node.raw);
        if (compiled === null) return;
        patterns.push({
          file: relative(repoRoot, file),
          line: text.slice(0, node.start).split('\n').length,
          source: node.raw,
          regex: compiled,
        });
      },
    }).visit(parsed.program);
  }
  return patterns;
}

function compile(literal: string): RegExp | null {
  const lastSlash = literal.lastIndexOf('/');
  const body = literal.slice(1, lastSlash);
  // The global and sticky flags carry `lastIndex` between calls, which would
  // make repeated measurement meaningless. Behaviour under stress is the same.
  const flags = literal.slice(lastSlash + 1).replace(/[gy]/g, '');
  try {
    return new RegExp(body, flags);
  } catch {
    return null;
  }
}

/** Characters every pattern is stressed with, whatever it looks like. */
const BASELINE_FILLERS = [' ', '\n', '\t', ';', ',', ':', '/', '"', "'", 'a', 'x', '0', '-', '*'];

/**
 * The literal runs of the pattern itself.
 *
 * The worst input for `/Access denied \| .* used Cloudflare/` is `'Access denied | '` repeated: a
 * prefix that the engine can start to match at each position. Only the pattern has that prefix, so
 * the code reads it from the pattern.
 */
function literalRuns(source: string): string[] {
  const runs: string[] = [];
  let current = '';
  for (let index = 0; index < source.length; index += 1) {
    const char = source.charAt(index);
    if (char === '\\') {
      const escaped = source.charAt(index + 1);
      if (/[^\w]/.test(escaped)) current += escaped;
      index += 1;
      continue;
    }
    if (/[[\]{}()|?*+^$.]/.test(char)) {
      if (current.length > 1) runs.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.length > 1) runs.push(current);
  return runs;
}

/**
 * Each contiguous join of the literal runs of the pattern, not only the first two.
 *
 * `/\]\((https?:\/\/[^)\s]+)\)/g` needs `](https://` (the first three runs), and is fast on
 * `/](https`. The number of joins is quadratic in the run count, which is small for a regular
 * expression, so the test tries all of them.
 */
function fillersFor(source: string): string[] {
  const runs = literalRuns(source);
  const joins: string[] = [];
  for (let start = 0; start < runs.length; start += 1) {
    let joined = '';
    for (let end = start; end < runs.length; end += 1) {
      joined += runs[end] ?? '';
      if (end > start) joins.push(joined);
    }
  }
  const candidates = [...BASELINE_FILLERS, ...runs, ...joins].filter((filler) => filler.length > 0);
  return [...new Set(candidates)];
}

const repoRoot = join(import.meta.dirname, '..', '..');
const patterns = collectPatterns(repoRoot);

describe('property: no regular expression in src/ backtracks catastrophically', () => {
  it('found patterns to test', () => {
    // If the extractor stops working, this test passes without a test of a pattern. This assertion
    // prevents that.
    assert.ok(patterns.length > 50, `only ${patterns.length} patterns found in src/`);
  });

  for (const pattern of patterns) {
    it(`${pattern.file}:${pattern.line} ${pattern.source}`, async () => {
      for (const filler of fillersFor(pattern.source)) {
        await assertLinearCost(
          `${pattern.source} on ${JSON.stringify(filler)} repeated`,
          Math.max(1, Math.floor(STRESS_CHARS / filler.length)),
          (repeats) => filler.repeat(repeats),
          (input) => pattern.regex.test(input),
        );
      }
    });
  }
});
