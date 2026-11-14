#!/usr/bin/env node
/**
 * Record what the DOM rules find in a real browser.
 *
 * `test/fixtures/browser-findings.json` holds small documents and the findings
 * that Chrome gives for each. The test suite has no browser, so it compares
 * jsdom with these recorded findings. Run this script after a change to a
 * document or to a rule, and read the diff of the fixture.
 *
 * It needs only a Chrome or Chromium binary: the page runs the browser bundle
 * and writes the findings into the document, and `--dump-dom` prints them.
 *
 * Usage: npm run record:browser-findings   (CHROME_BIN names another binary)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = join(import.meta.dirname, '..');
const fixturePath = join(repoRoot, 'test', 'fixtures', 'browser-findings.json');
const bundle = readFileSync(join(repoRoot, 'dist', 'browser', 'honeyguide.js'), 'utf8');

const CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];
const chrome = process.env.CHROME_BIN ?? CHROME_PATHS.find((path) => existsSync(path));
if (chrome === undefined) {
  console.error('No Chrome found. Set CHROME_BIN to a Chrome or Chromium binary.');
  process.exit(1);
}

// jsdom reads media queries as a screen of this width, so the browser gets the same one.
const VIEWPORT = '1024,768';
const RESULT_ATTRIBUTE = 'data-honeyguide-findings';

/** Runs in the page. The test builds the same strings from a jsdom scan. */
const collect = `addEventListener('DOMContentLoaded', () => {
  const results = Honeyguide.scanDom(document);
  const list = (kind, findings) =>
    findings.flatMap((finding) =>
      finding.nodes.map((node) => [finding.id.replace('honeyguide-', ''), kind, node.target[0]].join(' ')),
    );
  const found = [...list('violation', results.violations), ...list('incomplete', results.incomplete)];
  document.documentElement.setAttribute('${RESULT_ATTRIBUTE}', encodeURIComponent(JSON.stringify(found.sort())));
});`;

const workDir = mkdtempSync(join(tmpdir(), 'honeyguide-browser-'));
const run = (...args) =>
  execFileSync(chrome, ['--headless', '--disable-gpu', '--no-first-run', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  });

try {
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
  const pagePath = join(workDir, 'page.html');
  for (const document of fixture.documents) {
    // The scripts go in the head, so no path in the body changes.
    const scripts = `<script>${bundle}</script><script>${collect}</script>`;
    writeFileSync(
      pagePath,
      document.html.replace('</head>', () => `${scripts}</head>`),
    );
    const dumped = run(
      `--window-size=${VIEWPORT}`,
      `--user-data-dir=${join(workDir, 'profile')}`,
      '--dump-dom',
      pathToFileURL(pagePath).href,
    );
    const encoded = new RegExp(`${RESULT_ATTRIBUTE}="([^"]*)"`).exec(dumped)?.[1];
    if (encoded === undefined) throw new Error(`Chrome gave no findings for "${document.name}"`);
    document.findings = JSON.parse(decodeURIComponent(encoded));
  }
  fixture.reference = `${run('--version').trim()}, a ${VIEWPORT.replace(',', ' by ')} window, scripts on`;
  writeFileSync(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`);
  console.error(`Recorded ${fixture.documents.length} documents with ${fixture.reference}`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
