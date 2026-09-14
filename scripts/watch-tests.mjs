#!/usr/bin/env node
/**
 * Watch the TypeScript sources and re-run the suite on every change.
 *
 * Two processes, because the tests that run are COMPILED output: the compiler
 * has to be watching too, or the watcher happily re-runs yesterday's JavaScript
 * and reports it as green. It also compiles once before starting, so a clean
 * checkout works rather than failing on a missing build directory.
 */
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const run = (command, args) =>
  spawn(command, args, { cwd: repoRoot, stdio: 'inherit', shell: process.platform === 'win32' });

// A first build, so the watcher has something to run on a clean checkout.
const initial = spawnSync('npm', ['run', 'pretest'], {
  cwd: repoRoot,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (initial.status !== 0) {
  console.error('Initial compile failed; fix the errors above and rerun.');
  process.exit(initial.status ?? 1);
}

const compiler = run('npx', [
  'tsc',
  '-p',
  'tsconfig.test.json',
  '--watch',
  '--preserveWatchOutput',
]);
const tests = run(process.execPath, [join(repoRoot, 'scripts', 'run-tests.mjs'), '--watch']);

const stop = () => {
  compiler.kill();
  tests.kill();
};
process.on('SIGINT', () => {
  stop();
  process.exit(0);
});
for (const child of [compiler, tests]) {
  child.on('exit', (code) => {
    stop();
    process.exit(code ?? 0);
  });
}
