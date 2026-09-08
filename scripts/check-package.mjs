#!/usr/bin/env node
/**
 * Assert what `npm publish` would actually ship.
 *
 * Two failure modes this catches. Shipping too little: a build that did not run
 * leaves `dist` out and the package installs but does not import. Shipping too
 * much: a stray `.env`, the test build, or the corpus data ending up on the
 * registry. Both are silent without a check like this one.
 */
import { execFileSync } from 'node:child_process';

const REQUIRED = [
  'package.json',
  'README.md',
  'LICENSE',
  'SECURITY.md',
  'bin/honeyguide.js',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/readiness/index.js',
  'dist/readiness/index.d.ts',
  'dist/readiness/guidance.js',
  'dist/adapters/axe.js',
  'dist/cli/main.js',
  'dist/html/document.js',
  'dist/net/url-policy.js',
];

/** Nothing matching these may ever be published. */
const FORBIDDEN = [
  /^\.env/,
  /^test\//,
  /^build\//,
  /^validation\//,
  /^scripts\//,
  /^\.github\//,
  /\.test\.(?:js|ts)$/,
  /^src\/.*\.ts$/,
  /^node_modules\//,
];

const output = execFileSync('npm', ['pack', '--dry-run', '--json'], { encoding: 'utf8' });
const [manifest] = JSON.parse(output);
const files = manifest.files.map((entry) => entry.path);

const missing = REQUIRED.filter((name) => !files.includes(name));
const forbidden = files.filter((name) => FORBIDDEN.some((pattern) => pattern.test(name)));

if (missing.length > 0) {
  console.error(`Package is missing required files:\n  ${missing.join('\n  ')}`);
}
if (forbidden.length > 0) {
  console.error(`Package contains files that must not be published:\n  ${forbidden.join('\n  ')}`);
}
if (missing.length > 0 || forbidden.length > 0) {
  console.error(`\nActual contents (${files.length} files):\n  ${files.join('\n  ')}`);
  process.exitCode = 1;
} else {
  console.log(`Package contents OK: ${files.length} files, ${manifest.size} bytes packed.`);
}
