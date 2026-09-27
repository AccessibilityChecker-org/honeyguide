#!/usr/bin/env node
/**
 * Watch the sources and re-run the suite on every change.
 *
 * The tests that run are COMPILED output, so the compiler watches too. Each
 * run then does exactly what `npm test` does -- copies fixtures, rebuilds the
 * browser bundle, re-enumerates the test files -- because a watcher that
 * skipped those re-ran yesterday's fixtures against yesterday's bundle and
 * never noticed a test file added after it started.
 */
import { spawn, spawnSync } from 'node:child_process';
import { watch } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const shell = process.platform === 'win32';
const run = (command, args) => spawn(command, args, { cwd: repoRoot, stdio: 'inherit', shell });
const runSync = (command, args) =>
  spawnSync(command, args, { cwd: repoRoot, stdio: 'inherit', shell }).status ?? 1;

// A first full build, so a clean checkout works.
if (runSync('npm', ['run', 'pretest']) !== 0) {
  console.error('Initial compile failed; fix the errors above and rerun.');
  process.exit(1);
}

const compiler = run('npx', [
  'tsc',
  '-p',
  'tsconfig.test.json',
  '--watch',
  '--preserveWatchOutput',
]);

let running = false;
let queued = false;
let timer = null;

let inputsChanged = true;

function runSuite() {
  if (running) {
    queued = true;
    return;
  }
  running = true;
  // Fixtures and the bundle are inputs to the tests, not products of tsc, so
  // they are refreshed when a SOURCE changed -- never as a consequence of the
  // previous run, whose own copies into build/ would otherwise retrigger it
  // forever (twelve full runs a minute with nothing edited).
  if (inputsChanged) {
    inputsChanged = false;
    runSync(process.execPath, [join(repoRoot, 'scripts', 'prepare-tests.mjs')]);
    runSync(process.execPath, [join(repoRoot, 'scripts', 'build-browser.mjs')]);
  }
  const tests = run(process.execPath, [join(repoRoot, 'scripts', 'run-tests.mjs')]);
  tests.on('exit', () => {
    running = false;
    if (queued) {
      queued = false;
      schedule();
    }
  });
}

function schedule() {
  clearTimeout(timer);
  // Long enough for tsc --watch to have emitted the change being reacted to.
  timer = setTimeout(runSuite, 1_500);
}

// Only the sources are watched. tsc --watch turns a source change into compiled
// output within the debounce window, and watching build/ made the runner's own
// fixture copies count as changes.
for (const directory of ['test', 'src']) {
  try {
    watch(join(repoRoot, directory), { recursive: true }, () => {
      inputsChanged = true;
      schedule();
    });
  } catch {
    // Recursive watch is unavailable on some Linux kernels.
  }
}
schedule();

const stop = () => {
  compiler.kill();
  clearTimeout(timer);
};
process.on('SIGINT', () => {
  stop();
  process.exit(0);
});
compiler.on('exit', (code) => {
  stop();
  process.exit(code ?? 0);
});
