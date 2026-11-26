/**
 * The Markdown files of the repository have no character that a reader does not see. A
 * bidirectional control such as U+202E changes the order in which a viewer shows the text
 * after it, so a reader can see other text than the file holds.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Folders with files that the repository does not write by hand. */
const SKIPPED = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', 'fixtures']);

/** Zero-width characters, bidirectional controls, the word joiner, the BOM and the soft hyphen. */
const INVISIBLE = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u;

function markdownFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (SKIPPED.has(entry.name)) return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.endsWith('.md') ? [path] : [];
  });
}

describe('docs: text that a reader can see', () => {
  it('finds the Markdown files of the repository', () => {
    const names = markdownFiles(ROOT).map((path) => relative(ROOT, path));
    assert.ok(names.includes('README.md'), names.join(', '));
    assert.ok(names.includes(join('docs', 'cli.md')), names.join(', '));
  });

  it('has no invisible character in a Markdown file', () => {
    const found: string[] = [];
    for (const path of markdownFiles(ROOT)) {
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, index) => {
          const match = INVISIBLE.exec(line);
          if (match === null) return;
          const code = match[0].codePointAt(0)?.toString(16).toUpperCase() ?? '';
          found.push(`${relative(ROOT, path)}:${index + 1} U+${code.padStart(4, '0')}`);
        });
    }
    assert.deepEqual(found, []);
  });
});
