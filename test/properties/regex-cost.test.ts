/**
 * Every regular expression in `src/`, stress-tested for catastrophic backtracking.
 *
 * This exists because fixing them one at a time did not work. A reviewer found
 * one ReDoS; it was fixed; the next pass found three more in the same file; the
 * pass after that found another. Each was the same shape — a quantifier that
 * can match the delimiter it is bounded by — in a different place. Sweeping
 * every pattern at once, mechanically, is the only version of this that
 * converges: a new regex is covered the moment it is written, whether or not
 * anyone thinks to check it.
 *
 * The patterns are read out of the source with the TypeScript parser rather
 * than a regex, because finding regex literals with a regex is exactly the kind
 * of approximation this suite keeps getting wrong.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import ts from 'typescript';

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

function sourceFiles(root: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) found.push(path);
  }
  return found.sort();
}

function collectPatterns(repoRoot: string): FoundPattern[] {
  const patterns: FoundPattern[] = [];

  for (const file of sourceFiles(join(repoRoot, 'src'))) {
    const text = readFileSync(file, 'utf8');
    const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);

    const visit = (node: ts.Node): void => {
      if (ts.isRegularExpressionLiteral(node)) {
        const { line } = parsed.getLineAndCharacterOfPosition(node.getStart(parsed));
        const compiled = compile(node.text);
        if (compiled !== null) {
          patterns.push({
            file: relative(repoRoot, file),
            line: line + 1,
            source: node.text,
            regex: compiled,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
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
 * Literal runs taken from the pattern itself.
 *
 * The killer input for `/Access denied \| .* used Cloudflare/` is
 * `'Access denied | '` repeated — a prefix the engine can start matching at
 * every position and then abandon. Only the pattern knows what that prefix is,
 * so it is read back out of the pattern.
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
 * Every CONTIGUOUS join of the pattern's literal runs, not just the first two.
 *
 * Joining only the first pair missed a pattern that took ninety seconds on a
 * one-megabyte input: `/\]\((https?:\/\/[^)\s]+)\)/g` needs
 * `](https://` (the first THREE runs) and the property test tried `/](https` and
 * reported 1ms. The number of joins is quadratic in the run count, which for
 * a regular expression is small, so this is exhaustive rather than sampled.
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

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const patterns = collectPatterns(repoRoot);

describe('property: no regular expression in src/ backtracks catastrophically', () => {
  it('found patterns to test', () => {
    // If the extractor silently stops working, this property test would pass by
    // testing nothing at all — the exact failure mode it is here to prevent.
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
