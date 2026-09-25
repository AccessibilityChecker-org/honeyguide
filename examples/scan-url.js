#!/usr/bin/env node
/**
 * Scan a live URL for agent-accessibility barriers, against the real rendered
 * page so that runtime-only signals (computed styles, hydrated DOM) are visible.
 *
 *   npm i -D playwright && npx playwright install chromium
 *   npm run build
 *   node examples/scan-url.js https://example.com
 *
 * The integration is two lines: load the bundle, call it. Honeyguide ships a
 * self-contained browser build for exactly this, so there is nothing to
 * serialise and nothing to rebuild inside the page. A service embedding this
 * writes the same two lines, not one call per rule.
 */
import { createRequire } from 'node:module';

import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const url = process.argv[2];

if (!url) {
  console.error('usage: node examples/scan-url.js <url>');
  process.exit(1);
}

let bundlePath;
try {
  bundlePath = require.resolve('../dist/browser/honeyguide.js');
} catch {
  console.error('Browser bundle missing. Run `npm run build` first.');
  process.exit(1);
}

const browser = await chromium.launch();
try {
  // `bypassCSP`: a page whose Content-Security-Policy forbids inline or
  // same-origin scripts would otherwise block the injected bundle, and the scan
  // would fail on exactly the well-configured sites worth scanning.
  const context = await browser.newContext({ bypassCSP: true });
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });

  // The two lines.
  await page.addScriptTag({ path: bundlePath });
  const results = await page.evaluate(() => {
    const report = window.Honeyguide.scanSerializable(document);
    // The bundle runs in the page's own realm. Remove the global it defined so
    // nothing the page does afterwards can find or collide with it. Page code
    // that has already replaced DOM methods can still mislead any in-page
    // scanner, this one included; that is a property of running in the page.
    delete window.Honeyguide;
    return report;
  });

  report(results);
} finally {
  await browser.close();
}

function report(results) {
  const { violations, incomplete, summary } = results;
  console.log(`\nHoneyguide ${summary.version}: agent-accessibility scan of ${results.url}`);
  console.log(`${violations.length} violation(s), ${incomplete.length} needs-review\n`);

  for (const finding of violations) {
    console.log(`  [${finding.agentImpact}] ${finding.id}. ${finding.nodes.length} element(s)`);
    console.log(`     first: ${finding.nodes[0]?.target.join(' > ') ?? '(none)'}`);
    console.log(`     fix:   ${finding.remediation}`);
  }
  for (const finding of incomplete) {
    console.log(`  [needs-review] ${finding.id}. ${finding.nodes.length} element(s)`);
  }
  if (violations.length === 0 && incomplete.length === 0) {
    console.log('  No agent-accessibility barriers found in the rendered DOM.');
  }
}
