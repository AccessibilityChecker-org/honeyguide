#!/usr/bin/env node
/**
 * Scan a live URL for agent-accessibility barriers with Honeyguide, using Playwright to
 * load the real page (JS executed) and axe-core injected in the browser.
 *
 *   npm i -D playwright && npx playwright install chromium
 *   node examples/scan-url.js https://example.com
 *
 * This runs Honeyguide IN the page (via axe.configure) so computed-style signals work too.
 */
import { chromium } from 'playwright';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const axePath = require.resolve('axe-core/axe.min.js');
const url = process.argv[2];
if (!url) {
  console.error('usage: node examples/scan-url.js <url>');
  process.exit(1);
}

// Honeyguide's rules as an axe payload we can inject; check functions are serialized.
const { toAxePayload } = await import('../dist/adapters/axe.js');
const { metaById } = await import('../dist/index.js');
const configPayload = toAxePayload;

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.addScriptTag({ path: axePath });

  const payload = serializePayload(configPayload());
  const results = await page.evaluate(async (cfg) => {
    // rehydrate function bodies inside the page
    for (const c of cfg.checks) c.evaluate = new Function('return ' + c.evaluate)();
    for (const r of cfg.rules) if (r.matches) r.matches = new Function('return ' + r.matches)();
    /* global axe */
    axe.configure({ rules: cfg.rules, checks: cfg.checks });
    return axe.run(document, { runOnly: { type: 'tag', values: ['honeyguide'] } });
  }, payload);

  const violations = results.violations || [];
  console.log(`\nHoneyguide: agent-accessibility scan of ${url}`);
  console.log(
    `${violations.length} violation(s), ${(results.incomplete || []).length} needs-review\n`,
  );
  for (const v of violations) {
    const m = metaById[v.id];
    console.log(`  [${m?.agentImpact || '?'}] ${v.id}. ${v.nodes.length} element(s)`);
    console.log(`     fix: ${m?.remediation}`);
  }
  for (const v of results.incomplete || []) {
    console.log(`  [needs-review] ${v.id}. ${v.nodes.length} element(s)`);
  }
} finally {
  await browser.close();
}

// Serialize check/matches functions to strings so they cross into the page context.
function serializePayload(p) {
  return {
    checks: p.checks.map((c) => ({ ...c, evaluate: c.evaluate.toString() })),
    rules: p.rules.map((r) => ({ ...r, matches: r.matches ? r.matches.toString() : undefined })),
  };
}
