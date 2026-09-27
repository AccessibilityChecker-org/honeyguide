#!/usr/bin/env node
/**
 * Run the compiled test suite.
 *
 * `node --test` takes a directory on Node 18 and 20 but a glob on 22 and later,
 * and neither form works everywhere. Enumerating the files here and passing them
 * explicitly works on every version Honeyguide supports, on every platform.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const testRoot = join(repoRoot, 'build', 'test');

function collectTestFiles(directory) {
  const found = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...collectTestFiles(path));
    else if (entry.name.endsWith('.test.js')) found.push(path);
  }
  return found.sort();
}

/**
 * Refuse to run yesterday's JavaScript.
 *
 * `npm test` recompiles through `pretest`; anything else invoking this script
 * did not, and a sweep run against a stale build reports green for code that
 * is not there. Reverting a shipped fix and running `npm run sweeps` proved
 * exactly that: 158 passes, and `npm test` then failed on the same tree.
 */
/**
 * The newest modification time, and the file count, under a directory.
 *
 * Every file, not a chosen extension. `pretest` both compiles TypeScript and
 * COPIES `test/fixtures/**`, so a guard keyed on `.ts` blessed a run whose
 * HTML fixtures were stale: replacing a fixture that declares three tools with
 * one that declares none left four tests passing against inputs that were no
 * longer there. The count catches the other half — a deleted source leaves its
 * compiled output behind and moves no mtime at all.
 */
function treeState(directory) {
  let newest = 0;
  let files = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = treeState(path);
      newest = Math.max(newest, nested.newest);
      files += nested.files;
      continue;
    }
    newest = Math.max(newest, statSync(path).mtimeMs);
    files += 1;
  }
  return { newest, files };
}

function assertBuildIsCurrent() {
  let build;
  try {
    build = treeState(join(repoRoot, 'build'));
  } catch {
    return; // No build at all; the clearer error below covers it.
  }
  const src = treeState(join(repoRoot, 'src'));
  const test = treeState(join(repoRoot, 'test'));
  const newestSource = Math.max(src.newest, test.newest);

  const stale = newestSource > build.newest;
  // A deleted source leaves its compiled output behind and moves no mtime, so
  // `stale` cannot see it. Counting files cannot either: `sourceMap` emits two
  // outputs per input, so "build has fewer files than sources" needed more
  // non-emitting inputs than compiled ones — impossible in this tree, and the
  // guard's second half never fired once. Compare the paths instead.
  const orphaned = orphanedOutputs(repoRoot);

  if (!stale && orphaned === null) return;
  const because = stale ? 'sources are newer' : `${orphaned ?? 'a source'} has no source`;
  console.error(
    `The build is out of date with its sources (${because}), so this run would ` +
      'report on code that is no longer there.\n' +
      'Run "npm run pretest" first, or use "npm test", which does it for you.',
  );
  process.exit(1);
}

/**
 * The first compiled `.js` under `build/` with no `.ts` beside it in the tree
 * it came from, or null when every output still has a source.
 *
 * This is what a file count cannot express, and the only signal that survives
 * a deletion: nothing else about a removed source changes on disk.
 */
function orphanedOutputs(root) {
  const walk = (buildDir, sourceDir) => {
    let entries;
    try {
      entries = readdirSync(buildDir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      const buildPath = join(buildDir, entry.name);
      if (entry.isDirectory()) {
        const found = walk(buildPath, join(sourceDir, entry.name));
        if (found !== null) return found;
        continue;
      }
      if (!entry.name.endsWith('.js')) continue;
      const source = join(sourceDir, entry.name.replace(/\.js$/, '.ts'));
      if (!existsSync(source)) return relative(root, buildPath);
    }
    return null;
  };

  return (
    walk(join(root, 'build', 'src'), join(root, 'src')) ??
    walk(join(root, 'build', 'test'), join(root, 'test'))
  );
}

let files;
try {
  files = collectTestFiles(testRoot);
} catch {
  console.error(`No compiled tests in ${testRoot}. Run "npm run pretest" first.`);
  process.exit(1);
}

if (files.length === 0) {
  console.error(`No *.test.js files under ${testRoot}.`);
  process.exit(1);
}

// Arguments starting with `-` go to node; anything else selects test files by
// path substring, so `npm run sweeps` can run one directory on every Node
// version without relying on directory or glob support that differs between them.
const args = process.argv.slice(2);
const nodeFlags = args.filter((arg) => arg.startsWith('-'));
const filters = args.filter((arg) => !arg.startsWith('-'));
const selected =
  filters.length === 0
    ? files
    : files.filter((file) => filters.some((filter) => file.includes(filter)));

if (selected.length === 0) {
  console.error(`No test files matched ${filters.join(', ')}.`);
  process.exit(1);
}

assertBuildIsCurrent();

/**
 * A per-test ceiling, so a test that never settles FAILS instead of hanging.
 *
 * Unlike synchronous work — which no timeout can interrupt — a parked promise
 * can be, and a suite that hangs teaches nothing. One run here reported a
 * single test at eighty minutes, which turned out to be starvation by a
 * runaway process rather than a defect in the code under test; either way, a
 * ceiling makes it a result instead of a wait. Not available before Node 20.
 */
const TEST_TIMEOUT_MS = 120_000;
// `--test-timeout` arrived in Node 20.11 (and 21.2). `engines` allows 20.0, and
// an unknown flag is a startup error, so the check is on major AND minor.
const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split('.').map(Number);
const supportsTestTimeout =
  nodeMajor >= 22 || (nodeMajor === 21 && nodeMinor >= 2) || (nodeMajor === 20 && nodeMinor >= 11);
const timeoutFlag =
  supportsTestTimeout && !nodeFlags.some((flag) => flag.startsWith('--test-timeout'))
    ? [`--test-timeout=${TEST_TIMEOUT_MS}`]
    : [];

const child = spawn(process.execPath, ['--test', ...timeoutFlag, ...nodeFlags, ...selected], {
  stdio: 'inherit',
});
child.on('exit', (code, signal) => {
  if (signal !== null) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
