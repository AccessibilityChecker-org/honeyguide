/**
 * `scripts/docs/generate-api-docs.mjs` against the built type declarations.
 *
 * The script writes one page for each entry point of the package. The test
 * compares each page with the names that the built entry point exports.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = join(ROOT, 'scripts/docs/generate-api-docs.mjs');

interface TypedTarget {
  readonly types: string;
  readonly default: string;
}
interface PackageJson {
  readonly name: string;
  readonly exports: Readonly<Record<string, string | TypedTarget>>;
}
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as PackageJson;

const ENTRY_POINTS = Object.entries(pkg.exports).flatMap(([subpath, target]) =>
  typeof target === 'string' || !('types' in target)
    ? []
    : [
        {
          specifier: subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`,
          module: join(ROOT, target.default),
        },
      ],
);

const pageOf = (directory: string, specifier: string): string =>
  readFileSync(join(directory, `${specifier.replaceAll('/', '-')}.md`), 'utf8');

/** The text of one entry of a page: from its heading to the next heading. */
const entryOf = (page: string, name: string): string => {
  const start = page.indexOf(`### \`${name}\`\n`);
  assert.notEqual(start, -1, `no entry for ${name}`);
  const next = page.indexOf('\n##', start + 1);
  return page.slice(start, next === -1 ? undefined : next);
};

describe('the API reference', () => {
  let directory = '';

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'honeyguide-api-docs-'));
    execFileSync(process.execPath, [SCRIPT, directory], { cwd: ROOT, stdio: 'pipe' });
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('has one page for each entry point with types, and an index', () => {
    const expected = ENTRY_POINTS.map((entry) => `${entry.specifier.replaceAll('/', '-')}.md`);
    assert.deepEqual(readdirSync(directory).sort(), ['README.md', ...expected].sort());
    const index = readFileSync(join(directory, 'README.md'), 'utf8');
    for (const entry of ENTRY_POINTS) {
      assert.ok(index.includes(`\`${entry.specifier}\``), `${entry.specifier} is not in the index`);
    }
  });

  it.each(ENTRY_POINTS)('lists each value that $specifier exports', async (entry) => {
    const exported = (await import(pathToFileURL(entry.module).href)) as Record<string, unknown>;
    const page = pageOf(directory, entry.specifier);
    for (const name of Object.keys(exported)) {
      assert.ok(page.includes(`### \`${name}\`\n`), `${entry.specifier} has no entry for ${name}`);
    }
  });

  it('lists a type that an entry point exports from another module', () => {
    const entry = entryOf(pageOf(directory, 'honeyguide/readiness'), 'ReadinessReport');
    assert.match(entry, /interface ReadinessReport \{/);
    assert.match(entry, /readonly score: number;/);
  });

  it('gives the comment and the declaration of a function', () => {
    const entry = entryOf(pageOf(directory, 'honeyguide'), 'scanDom');
    assert.match(entry, /Scan a Document or Element for agent-accessibility barriers\./);
    assert.match(entry, /- `root`: a Document or Element\./);
    assert.match(
      entry,
      /- Throws `InvalidArgumentError`: when `root` is not a Document or Element/,
    );
    assert.match(
      entry,
      /function scanDom\(root\?: Document \| Element, options\?: DomScanOptions\)/,
    );
    assert.doesNotMatch(entry, /export|declare/);
  });

  it('leaves out a member that is internal or private', () => {
    const origin = entryOf(pageOf(directory, 'honeyguide/readiness'), 'OriginScan');
    assert.match(origin, /readonly origin: string;/);
    assert.doesNotMatch(origin, /@internal|readonly context|readonly resolved/);
    for (const entry of ENTRY_POINTS) {
      assert.doesNotMatch(pageOf(directory, entry.specifier), /^\s*(?:#private|private )/m);
    }
  });
});
