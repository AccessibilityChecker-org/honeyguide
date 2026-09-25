#!/usr/bin/env node
/**
 * Refuse to publish when the git tag and package.json disagree, which is how a
 * v1.0.1 tag ends up publishing 1.0.0 to the registry.
 */
import { readFileSync } from 'node:fs';

const tag = process.argv[2] ?? '';
const expected = tag.replace(/^v/, '');
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const generated = readFileSync(new URL('../src/version.ts', import.meta.url), 'utf8');
if (!generated.includes(`'${version}'`)) {
  console.error(
    `src/version.ts does not carry ${version}; run "node scripts/sync-version.mjs" and commit it.`,
  );
  process.exitCode = 1;
}
if (expected !== version) {
  console.error(`Tag ${tag} does not match package.json version ${version}.`);
  process.exitCode = 1;
} else {
  console.log(`Tag ${tag} matches package.json version ${version}.`);
}
