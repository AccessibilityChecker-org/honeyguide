#!/usr/bin/env node
/**
 * Assert what `npm publish` would ship.
 *
 * Too little: a build that did not run leaves `dist` out, and the package installs but does not
 * import. Too much: a stray `.env`, the test build or the corpus data on the registry. Neither
 * shows without this check.
 */
import { execSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

/**
 * The files that `exports` in package.json does not name. The check reads
 * the subpath targets from `exports`.
 */
const REQUIRED = [
  'src/index.ts',
  'package.json',
  'README.md',
  'LICENSE',
  'SECURITY.md',
  'bin/honeyguide.js',
  // The bin file imports this one.
  'dist/cli/main.js',
  // The command starts this file as a child process for `--dom`.
  'dist/cli/dom-child.js',
];

/** Nothing matching these may ever be published. */
const FORBIDDEN = [
  /^\.env/,
  /^test\//,
  /^build\//,
  /^validation\//,
  /^scripts\//,
  /^tools\//,
  /^\.github\//,
  /\.test\.(?:js|ts)$/,
  /^node_modules\//,
];

/**
 * The documented dependencies of the package. SECURITY.md and SPEC.md describe this list.
 * A new entry must change them too, so an addition fails here first.
 */
const DOCUMENTED_DEPENDENCIES = [
  '@apidevtools/swagger-parser',
  'content-security-policy-parser',
  'dom-accessibility-api',
  'parse5',
  'robots-parser',
  'undici',
];
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const declared = Object.keys(pkg.dependencies ?? {}).sort();
if (JSON.stringify(declared) !== JSON.stringify(DOCUMENTED_DEPENDENCIES)) {
  console.error(
    `package.json dependencies (${declared.join(', ')}) differ from the documented list ` +
      `(${DOCUMENTED_DEPENDENCIES.join(', ')}). Update SECURITY.md, SPEC.md ` +
      'and this script together.',
  );
  process.exit(1);
}

// Through the shell: on Windows, npm is `npm.cmd`, which Node starts only through a shell.
const output = execSync('npm pack --dry-run --json', { encoding: 'utf8' });

// `npm pack` runs the prepack lifecycle first, and anything those scripts print
// lands on the same stream as the JSON. Take the JSON, not the whole stream:
// it starts at the first line that opens an array or an object.
const start = output.search(/^[[{]/m);
if (start === -1) {
  console.error(`npm pack produced no JSON:\n${output}`);
  process.exit(1);
}
// npm 10 and 11 print an array of manifests. npm 12 prints an object with the
// package name as key.
const packed = JSON.parse(output.slice(start));
const manifest = Array.isArray(packed) ? packed[0] : packed[pkg.name];
if (manifest === undefined) {
  console.error(`npm pack reported no package with the name ${pkg.name}:\n${output}`);
  process.exit(1);
}
const files = manifest.files.map((entry) => entry.path);

// A subpath whose target is not in the tarball installs and then fails on import.
const exportTargets = Object.values(pkg.exports)
  .flatMap((target) => (typeof target === 'string' ? [target] : Object.values(target)))
  .map((target) => posix.normalize(target));
const missing = [...new Set([...REQUIRED, ...exportTargets])].filter(
  (name) => !files.includes(name),
);
const forbidden = files.filter((name) => FORBIDDEN.some((pattern) => pattern.test(name)));

if (missing.length > 0) {
  console.error(`Package is missing required files:\n  ${missing.join('\n  ')}`);
}
if (forbidden.length > 0) {
  console.error(`Package contains files that must not be published:\n  ${forbidden.join('\n  ')}`);
}
// Every source map must resolve to something a consumer can actually open,
// either a packaged file or content embedded in the map itself. A map that
// points at a file nobody received breaks step-through debugging silently.
const packaged = new Set(files);
const danglingMaps = [];
for (const name of files.filter((file) => file.endsWith('.map'))) {
  const map = JSON.parse(readFileSync(name, 'utf8'));
  const embedded = Array.isArray(map.sourcesContent) && map.sourcesContent.some(Boolean);
  if (embedded) continue;
  for (const [index, source] of (map.sources ?? []).entries()) {
    const resolved = posix.normalize(posix.join(posix.dirname(name), source));
    if (!packaged.has(resolved)) danglingMaps.push(`${name} -> ${source} (index ${index})`);
  }
}
if (danglingMaps.length > 0) {
  console.error(
    `Source maps reference files the package does not contain:\n  ${danglingMaps.slice(0, 10).join('\n  ')}`,
  );
}

if (missing.length > 0 || forbidden.length > 0 || danglingMaps.length > 0) {
  console.error(`\nActual contents (${files.length} files):\n  ${files.join('\n  ')}`);
  process.exitCode = 1;
} else {
  console.log(
    `Package contents OK: ${files.length} files, ${manifest.size} bytes packed, all source maps resolve.`,
  );
}

// `npm publish` normalises package.json as it uploads and DROPS what it judges
// invalid, with only a warning. 1.0.0 shipped without its `bin` entry that way:
// npm 11.20 rejected `./bin/honeyguide.js`, so the package installed but
// `npx honeyguide` had no command. `npm pack` does not apply that normalisation;
// a dry-run publish does, so ask it, and fail on any correction at all.
// The dry run exits 1 when this version is already on npm, which is the normal state of a
// pull request that does not change the version. Its warnings come before that error, so
// read them either way, and fail only on another error.
const dryRun = spawnSync('npm', ['publish', '--dry-run', '--ignore-scripts'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
});
const publishDryRun = `${dryRun.stdout ?? ''}${dryRun.stderr ?? ''}`;
const alreadyPublished = /cannot publish over|previously published|EPUBLISHCONFLICT/i;
if (dryRun.status !== 0 && !alreadyPublished.test(publishDryRun)) {
  console.error(`npm publish --dry-run failed:\n${publishDryRun.slice(-2000)}`);
  process.exitCode = 1;
}
if (/auto-corrected|was invalid and removed/i.test(publishDryRun)) {
  const corrections = publishDryRun
    .split('\n')
    .filter((line) => /warn publish/i.test(line))
    .join('\n');
  console.error(`npm publish would change package.json while publishing:\n${corrections}`);
  console.error('Run "npm pkg fix" and commit the result.');
  process.exitCode = 1;
}
const binFiles = Object.values(pkg.bin ?? {});
if (binFiles.length === 0) {
  console.error('package.json declares no bin, so `npx honeyguide` would have nothing to run.');
  process.exitCode = 1;
}
