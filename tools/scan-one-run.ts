/**
 * Scan one captured agent run, and print a single JSON line about it.
 *
 * Runs in its own process on purpose: scanning hundreds of large captured DOMs
 * in one process exhausts memory, and a crash on one run should not take the
 * whole validation with it.
 *
 * Usage: node build/tools/scan-one-run.js <run-directory>
 * (`npm run tools:build` compiles this file to `build/tools/`.)
 *
 * The directory is expected to hold `report.json` from the agent harness and
 * the DOM snapshots it captured. The corpus itself is not part of this
 * repository; see docs/validation.md.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { JSDOM, VirtualConsole } from 'jsdom';

import { metaById, scan } from '../src/index.js';
import type { EnrichedResults } from '../src/index.js';

/** Exit code for a call with a missing or unusable argument. */
const USAGE_ERROR = 2;

/** Barrier codes the agent harness records that are agent-specific, not WCAG. */
const CUSTOM_CODE = /^(F\d+|BLOCKED_|CHECKOUT_|NAV_)/;

/** Node counts per rule id. */
type RuleCounts = Record<string, number>;

/** The fields of the agent harness `report.json` that this tool reads. */
interface AgentReport {
  readonly barrierCodes?: readonly string[];
  readonly codes?: readonly string[];
  readonly site?: string;
  readonly url?: string;
  readonly outcome?: string;
}

interface Snapshot {
  readonly path: string;
  readonly stage: string;
}

interface Tallies {
  readonly honeyguideRules: RuleCounts;
  readonly violationRules: RuleCounts;
  readonly byStage: Record<string, RuleCounts>;
}

const add = (counts: RuleCounts, id: string, amount: number): void => {
  counts[id] = (counts[id] ?? 0) + amount;
};

/** Captured DOM snapshots, with the funnel stage each belongs to. */
const findSnapshots = (directory: string): Snapshot[] => {
  const found: Snapshot[] = [];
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
};

const scanSnapshot = (path: string): EnrichedResults => {
  const dom = new JSDOM(readFileSync(path, 'utf8'), { virtualConsole: new VirtualConsole() });
  try {
    return scan(dom.window.document);
  } finally {
    dom.window.close();
  }
};

const tallySnapshots = (snapshots: readonly Snapshot[]): Tallies => {
  const tallies: Tallies = { honeyguideRules: {}, violationRules: {}, byStage: {} };
  for (const snapshot of snapshots) {
    const results = scanSnapshot(snapshot.path);
    const stage = (tallies.byStage[snapshot.stage] ??= {});
    for (const finding of results.violations) {
      add(tallies.violationRules, finding.id, finding.nodes.length);
    }
    for (const finding of [...results.violations, ...results.incomplete]) {
      add(tallies.honeyguideRules, finding.id, finding.nodes.length);
      add(stage, finding.id, finding.nodes.length);
    }
  }
  return tallies;
};

const countAgentCodes = (report: AgentReport): RuleCounts => {
  const agentCodes: RuleCounts = {};
  for (const code of report.barrierCodes ?? report.codes ?? []) {
    if (CUSTOM_CODE.test(code)) add(agentCodes, code, 1);
  }
  return agentCodes;
};

const readReport = (runDir: string): AgentReport => {
  const reportPath = join(runDir, 'report.json');
  if (!existsSync(reportPath)) {
    console.error(`no report.json in ${runDir}`);
    process.exit(USAGE_ERROR);
  }
  return JSON.parse(readFileSync(reportPath, 'utf8')) as AgentReport;
};

const main = (runDir: string | undefined): void => {
  if (runDir === undefined) {
    console.error('usage: node build/tools/scan-one-run.js <run-directory>');
    process.exit(USAGE_ERROR);
  }
  const report = readReport(runDir);
  const snapshots = findSnapshots(runDir);
  const tallies = tallySnapshots(snapshots);
  const agentCodes = countAgentCodes(report);

  // A code "overlaps" when Honeyguide also flagged a rule carrying that failure
  // code; the rest are gaps Honeyguide did not see.
  const firedCodes = new Set(
    Object.keys(tallies.honeyguideRules)
      .map((id) => metaById.get(id)?.failureCode)
      .filter((code) => code != null),
  );
  const codes = Object.keys(agentCodes);

  process.stdout.write(
    `${JSON.stringify({
      run: runDir,
      site: report.site ?? report.url ?? '',
      outcome: report.outcome ?? 'UNKNOWN',
      snapshots: snapshots.length,
      agentCodes,
      overlap: codes.filter((code) => firedCodes.has(code)),
      agentOnly: codes.filter((code) => !firedCodes.has(code)),
      ...tallies,
    })}\n`,
  );
};

main(process.argv[2]);
