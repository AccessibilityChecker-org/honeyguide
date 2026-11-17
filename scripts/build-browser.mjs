#!/usr/bin/env node
/**
 * Build the standalone browser bundle.
 *
 * One self-contained script that a page can load with a script tag, exposing
 * `window.Honeyguide`. This is what makes `page.addScriptTag` possible and
 * removes any reason to serialise rule functions and rebuild them with
 * `new Function` inside the page.
 *
 * esbuild is a dev dependency. The bundle it produces is self-contained: it
 * carries dom-accessibility-api (accessible names) and nothing else, and the
 * check below refuses a bundle that reaches for Node.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { build } from 'esbuild';

const repoRoot = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const outfile = join(repoRoot, 'dist', 'browser', 'honeyguide.js');

const banner = [
  `/*! Honeyguide ${pkg.version} | MIT | ${pkg.homepage}`,
  ' * Agent-accessibility DOM rules, as one script.',
  ' * Load with a script tag, then call window.Honeyguide.scanDom(document).',
  ' */',
].join('\n');

const result = await build({
  entryPoints: [join(repoRoot, 'src', 'browser.ts')],
  bundle: true,
  format: 'iife',
  globalName: 'Honeyguide',
  platform: 'browser',
  target: ['es2022'],
  outfile,
  sourcemap: false,
  minify: false,
  legalComments: 'inline',
  banner: { js: banner },
  metafile: true,
});

const bytes = readFileSync(outfile).byteLength;

// The bundle is loaded into pages we do not control, so it must not reach for
// anything outside itself. A `require(`, `import(` or `process.` in the output
// means a Node-only path leaked into it.
const source = readFileSync(outfile, 'utf8');
const leaks = [
  ['require(', /\brequire\s*\(/],
  ['dynamic import(', /\bimport\s*\(/],
  ['process.', /\bprocess\s*\./],
  ['node: specifier', /['"]node:/],
].filter(([, pattern]) => pattern.test(source));

if (leaks.length > 0) {
  console.error(
    `Browser bundle leaks Node-only references: ${leaks.map(([name]) => name).join(', ')}`,
  );
  process.exit(1);
}

// Keep a record of what went in, so a contributor can see an accidental import
// of the readiness audit (which makes network requests). The record is in
// `build/`, so it is not in the npm package.
const inputs = Object.keys(result.metafile.outputs[Object.keys(result.metafile.outputs)[0]].inputs);
const moduleList = join('build', 'browser', 'honeyguide.modules.json');
mkdirSync(join(repoRoot, 'build', 'browser'), { recursive: true });
writeFileSync(
  join(repoRoot, moduleList),
  `${JSON.stringify({ version: pkg.version, bytes, modules: inputs.sort() }, null, 2)}\n`,
);

// Progress goes to stderr: stdout may be a machine-readable stream for whatever
// invoked the build.
console.error(
  `Browser bundle: ${bytes} bytes from ${inputs.length} modules -> dist/browser/honeyguide.js (module list: ${moduleList})`,
);
