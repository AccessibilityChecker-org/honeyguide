/**
 * `scripts/check-package.mjs` against the output of `npm pack --json`.
 *
 * npm 10 and 11 print an array of manifests, and npm 12 prints an object with
 * the package name as key. A stand-in `npm` on `PATH` prints each form, so the
 * test needs no build and no network.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = join(ROOT, 'scripts/check-package.mjs');

interface PackageJson {
  readonly name: string;
  readonly exports: Readonly<Record<string, string | Readonly<Record<string, string>>>>;
}
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as PackageJson;

const EXPORT_TARGETS = Object.values(pkg.exports)
  .flatMap((target) => (typeof target === 'string' ? [target] : Object.values(target)))
  .map((target) => posix.normalize(target));

/** What a complete tarball of this package holds, as far as the script asks. */
const COMPLETE = [
  'src/index.ts',
  'package.json',
  'README.md',
  'LICENSE',
  'SECURITY.md',
  'bin/honeyguide.js',
  'dist/cli/main.js',
  ...EXPORT_TARGETS,
];

const manifestOf = (paths: readonly string[]): unknown => ({
  name: pkg.name,
  size: 1234,
  files: paths.map((path) => ({ path, size: 1, mode: 420 })),
});
const asNpm11 = (paths: readonly string[]): string => JSON.stringify([manifestOf(paths)], null, 2);
const asNpm12 = (paths: readonly string[], name = pkg.name): string =>
  JSON.stringify({ [name]: manifestOf(paths) }, null, 2);

let bin = '';

beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'honeyguide-npm-'));
  const npm = join(bin, 'npm');
  writeFileSync(npm, '#!/bin/sh\nprintf \'%s\' "$PACK_OUTPUT"\n');
  chmodSync(npm, 0o755);
});

afterAll(() => {
  rmSync(bin, { recursive: true });
});

function check(packOutput: string): { status: number | null; text: string } {
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`,
      PACK_OUTPUT: packOutput,
    },
  });
  return { status: result.status, text: result.stdout + result.stderr };
}

describe('check-package: the output of npm pack --json', () => {
  for (const [npm, print] of [
    ['npm 10 and 11', asNpm11],
    ['npm 12', asNpm12],
  ] as const) {
    it(`accepts a complete package from ${npm}`, () => {
      const { status, text } = check(print(COMPLETE));
      assert.match(text, new RegExp(`^Package contents OK: ${COMPLETE.length} files, 1234 bytes`));
      assert.equal(status, 0);
    });

    it(`accepts the output of ${npm} after the output of a lifecycle script`, () => {
      const { status } = check(`> ${pkg.name} prepack\n> built 3 files\n${print(COMPLETE)}`);
      assert.equal(status, 0);
    });

    it(`names each file that the package from ${npm} does not have`, () => {
      // An export target, the bin file, and the module that the bin file imports.
      const absent = ['bin/honeyguide.js', 'dist/cli/main.js', 'dist/index.js'];
      const { status, text } = check(print(COMPLETE.filter((path) => !absent.includes(path))));
      assert.ok(
        text.startsWith(`Package is missing required files:\n  ${absent.join('\n  ')}\n`),
        text,
      );
      assert.equal(status, 1);
    });

    it(`names a file from ${npm} that must not be in the package`, () => {
      const { status, text } = check(print([...COMPLETE, '.env']));
      assert.match(text, /^Package contains files that must not be published:\n {2}\.env\n/);
      assert.equal(status, 1);
    });
  }

  it('fails with a clear message when npm 12 names another package', () => {
    const { status, text } = check(asNpm12(COMPLETE, 'another-package'));
    assert.match(text, new RegExp(`^npm pack reported no package with the name ${pkg.name}:`));
    assert.equal(status, 1);
  });

  it('fails with a clear message when npm prints no JSON', () => {
    const { status, text } = check('npm error code ENOENT\n');
    assert.match(text, /^npm pack produced no JSON:\nnpm error code ENOENT/);
    assert.equal(status, 1);
  });
});
