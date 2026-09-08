#!/usr/bin/env node
/**
 * Refuse to publish when the git tag and package.json disagree, which is how a
 * v1.0.1 tag ends up publishing 1.0.0 to the registry.
 */
import { readFileSync } from 'node:fs';

const tag = process.argv[2] ?? '';
const expected = tag.replace(/^v/, '');
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

if (expected !== version) {
  console.error(`Tag ${tag} does not match package.json version ${version}.`);
  process.exitCode = 1;
} else {
  console.log(`Tag ${tag} matches package.json version ${version}.`);
}
