#!/usr/bin/env node
/**
 * Run the compiled test suite.
 *
 * `node --test` takes a directory on Node 18 and 20 but a glob on 22 and later,
 * and neither form works everywhere. Enumerating the files here and passing them
 * explicitly works on every version Honeyguide supports, on every platform.
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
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

const extraArgs = process.argv.slice(2);
const child = spawn(process.execPath, ['--test', ...extraArgs, ...files], { stdio: 'inherit' });
child.on('exit', (code, signal) => {
  if (signal !== null) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
