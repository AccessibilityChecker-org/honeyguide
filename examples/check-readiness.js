#!/usr/bin/env node
/**
 * Check the agent readiness of a site: a score from 0 to 100 across the core, extended and
 * emerging buckets (crawler access, server-rendered content, llms.txt, JSON-LD, MCP/A2A/OpenAPI,
 * transport trust). Passive GET requests only, unless you pass --probe. Needs Node 24 or later.
 *
 * This is the library version of the CLI command. Prefer `npx honeyguide <url>`.
 *
 *   node examples/check-readiness.js https://store.example [--probe]
 */
import { checkReadiness } from '../dist/readiness/index.js';

const site = process.argv[2];
const probe = process.argv.includes('--probe');
if (!site) {
  console.error('usage: node examples/check-readiness.js <url> [--probe]');
  process.exit(1);
}

const r = await checkReadiness(site, { probe });
console.log(`\nHoneyguide Readiness. ${r.site}   →   ${r.score}/100 (${r.label})\n`);
console.log(
  `  core ${r.buckets.core.earned}/${r.buckets.core.available}   extended ${r.buckets.extended.earned}/${r.buckets.extended.available}   emerging +${r.buckets.emerging.points}\n`,
);
const ICON = { pass: '✅', partial: '⚠️ ', fail: '❌', na: '· ' };
for (const c of r.checks) {
  console.log(`  ${ICON[c.status]} [${c.category}] ${c.id}`);
  console.log(`       ${c.evidence}`);
  if (c.status === 'fail' && c.remediation) console.log(`       fix: ${c.remediation}`);
}
if (r.buckets.emerging.signals.length) {
  console.log(`\n  emerging signals: ${r.buckets.emerging.signals.map((s) => s.id).join(', ')}`);
}
