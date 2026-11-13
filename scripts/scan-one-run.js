#!/usr/bin/env node
/**
 * Scan one captured agent run, and print a single JSON line about it.
 *
 * Runs in its own process on purpose: scanning hundreds of large captured DOMs
 * in one process exhausts memory, and a crash on one run should not take the
 * whole validation with it.
 *
 * Usage: node scripts/scan-one-run.js <run-directory>
 *
 * The directory is expected to hold `report.json` from the agent harness and
 * the DOM snapshots it captured. The corpus itself is not part of this
 * repository; see docs/validation.md.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { JSDOM, VirtualConsole } from 'jsdom';

import { scanDom, metaById } from '../dist/index.js';

const runDir = process.argv[2];
if (!runDir) {
  console.error('usage: node scripts/scan-one-run.js <run-directory>');
  process.exit(2);
}

const reportPath = join(runDir, 'report.json');
if (!existsSync(reportPath)) {
  console.error(`no report.json in ${runDir}`);
  process.exit(2);
}

const report = JSON.parse(readFileSync(reportPath, 'utf8'));

/** Barrier codes the agent harness records that are agent-specific, not WCAG. */
const CUSTOM_CODE = /^(F\d+|BLOCKED_|CHECKOUT_|NAV_)/;

const snapshots = findSnapshots(runDir);
const honeyguideRules = {};
const violationRules = {};
const byStage = {};

for (const snapshot of snapshots) {
  const html = readFileSync(snapshot.path, 'utf8');
  const dom = new JSDOM(html, { virtualConsole: new VirtualConsole() });
  try {
    const results = scanDom(dom.window.document);
    const stage = (byStage[snapshot.stage] ??= {});
    for (const finding of results.violations) {
      honeyguideRules[finding.id] = (honeyguideRules[finding.id] ?? 0) + finding.nodes.length;
      violationRules[finding.id] = (violationRules[finding.id] ?? 0) + finding.nodes.length;
      stage[finding.id] = (stage[finding.id] ?? 0) + finding.nodes.length;
    }
    for (const finding of results.incomplete) {
      honeyguideRules[finding.id] = (honeyguideRules[finding.id] ?? 0) + finding.nodes.length;
      stage[finding.id] = (stage[finding.id] ?? 0) + finding.nodes.length;
    }
  } finally {
    dom.window.close();
  }
}

const agentCodes = {};
for (const code of report.barrierCodes ?? report.codes ?? []) {
  if (CUSTOM_CODE.test(code)) agentCodes[code] = (agentCodes[code] ?? 0) + 1;
}

// A code "overlaps" when Honeyguide also flagged a rule carrying that failure
// code; the rest are gaps Honeyguide did not see.
const firedCodes = new Set(
  Object.keys(honeyguideRules)
    .map((id) => metaById.get(id)?.failureCode)
    .filter((code) => code != null),
);
const overlap = Object.keys(agentCodes).filter((code) => firedCodes.has(code));
const agentOnly = Object.keys(agentCodes).filter((code) => !firedCodes.has(code));

process.stdout.write(
  `${JSON.stringify({
    run: runDir,
    site: report.site ?? report.url ?? '',
    outcome: report.outcome ?? 'UNKNOWN',
    snapshots: snapshots.length,
    agentCodes,
    overlap,
    agentOnly,
    honeyguideRules,
    violationRules,
    byStage,
  })}\n`,
);

/** Captured DOM snapshots, with the funnel stage each belongs to. */
function findSnapshots(directory) {
  const found = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...findSnapshots(path));
      continue;
    }
    if (!entry.name.endsWith('.html')) continue;
    const stage = /^(\d+[-_])?([a-z-]+)/i.exec(entry.name)?.[2] ?? 'unknown';
    found.push({ path, stage });
  }
  return found;
}
