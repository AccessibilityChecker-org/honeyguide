/**
 * `scripts/check-package.mjs` against the output of `npm pack --json`.
 *
 * A stand-in `npm` on `PATH` prints the array of npm 10 and 11 or the object
 * of npm 12, so the test needs no build and no network. The stand-in is a
 * shell script, and `npm.cmd` for `cmd.exe` on Windows.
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
  'dist/cli/dom-child.js',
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
  // `cmd.exe` cannot print a variable of more than one line, so Node prints it.
  const print = join(bin, 'print.mjs');
  writeFileSync(print, 'process.stdout.write(process.env.PACK_OUTPUT ?? "");\n');
  const npm = join(bin, 'npm');
  writeFileSync(npm, `#!/bin/sh\nexec "${process.execPath}" "${print}"\n`);
  chmodSync(npm, 0o755);
  writeFileSync(join(bin, 'npm.cmd'), `@"${process.execPath}" "${print}"\r\n`);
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
    it(`accepts a complete package from ${npm}, also after the output of a lifecycle script`, () => {
      for (const before of ['', `> ${pkg.name} prepack\n> built 3 files\n`]) {
        const { status, text } = check(before + print(COMPLETE));
        assert.match(
          text,
          new RegExp(`^Package contents OK: ${COMPLETE.length} files, 1234 bytes`),
        );
        assert.equal(status, 0);
      }
    });
  }

  it('names each file that the package does not have', () => {
    // An export target, the bin file, and the module that the bin file imports.
    const absent = ['bin/honeyguide.js', 'dist/cli/main.js', 'dist/index.js'];
    const { status, text } = check(asNpm12(COMPLETE.filter((path) => !absent.includes(path))));
    assert.ok(
      text.startsWith(`Package is missing required files:\n  ${absent.join('\n  ')}\n`),
      text,
    );
    assert.equal(status, 1);
  });

  it('names a file that must not be in the package', () => {
    const { status, text } = check(asNpm12([...COMPLETE, '.env']));
    assert.match(text, /^Package contains files that must not be published:\n {2}\.env\n/);
    assert.equal(status, 1);
  });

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
