/**
 * Honeyguide ↔ agent validation loop (orchestrator).
 *
 * Correlates Honeyguide's STATIC predictions against the checkout-agent's REAL behavioral
 * outcomes. Each run is scanned in its own child process (scan-one-run) so jsdom's
 * memory is reclaimed per run: scanning hundreds of large real DOMs in one process OOMs.
 *
 * Findings are split by source: Honeyguide is judged ONLY on agent-specific ("custom")
 * barriers, never on ones axe-core already covers.
 *
 * Usage: npm run validate -- [agent-output-dir]
 * (`npm run tools:build` compiles this file to `build/tools/`, next to scan-one-run.)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { agentOutputDir, parseScanOutput } from './validate-support.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** The compiled file runs from `build/tools/`, two levels below the repository. */
const REPO_ROOT = path.resolve(here, '../..');
const AGENT_OUT = agentOutputDir(process.argv[2], REPO_ROOT);
const OUT_DIR = path.resolve(REPO_ROOT, 'validation');
const NAV_DEADEND = new Set(['CHECKOUT_UNAVAILABLE', 'BLOCKED_A11Y']);
const COMPLETED = new Set(['SUCCESS_REACHED_PAYMENT', 'SUCCESS_PAYMENT_SUBMITTED']);
const STAGES = ['home', 'product', 'cart', 'checkout_entry', 'forms_filled', 'payment_form'];
/** A captured run holds large DOM snapshots, so its JSON line can be large too. */
const CHILD_OUTPUT_LIMIT = 64 * 1024 * 1024;
/** The number of failures that the summary file keeps. */
const FAILURES_KEPT = 20;

type Counts = Record<string, number>;

/** One line of scan-one-run output. */
interface ScannedRun {
  readonly run: string;
  readonly site: string;
  readonly outcome: string;
  readonly snapshots: number;
  readonly agentCodes: Counts;
  readonly overlap: readonly string[];
  readonly agentOnly: readonly string[];
  readonly honeyguideRules: Counts;
  readonly violationRules: Counts;
  readonly byStage: Record<string, Counts>;
}

interface RunResult extends ScannedRun {
  readonly completed: boolean;
  readonly navDeadEnd: boolean;
}

interface Failure {
  readonly runDir: string;
  readonly reason: string;
}

interface ViolationTally {
  runs: number;
  nodes: number;
}

interface Summary {
  readonly agentOutputDir: string;
  readonly runsAnalyzed: number;
  readonly realSiteRuns: number;
  readonly outcomes: Counts;
  readonly coverage: {
    readonly runsWhereAgentRecordedCustomCodes: number;
    readonly runsWhereHoneyguideCaughtOne: number;
    readonly codeOverlap: Counts;
    readonly gapsByCode: Counts;
  };
  readonly stagePrevalence: Record<string, Counts>;
  readonly violationPrevalence: Record<string, ViolationTally>;
  readonly falsePositiveWatch: {
    readonly completedRuns: number;
    readonly findingsByRule: Counts;
  };
  readonly runsFailed: number;
  readonly failures: readonly Failure[];
}

const add = (counts: Counts, key: string, amount = 1): void => {
  counts[key] = (counts[key] ?? 0) + amount;
};

const tally = (values: readonly string[]): Counts => {
  const counts: Counts = {};
  for (const value of values) add(counts, value);
  return counts;
};

const findRuns = (root: string): string[] => {
  const runs: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      if (fs.existsSync(path.join(child, 'report.json'))) runs.push(child);
      else walk(child);
    }
  };
  try {
    walk(root);
  } catch {
    // A missing or unreadable corpus means no runs; the caller reports it.
  }
  return runs;
};

const failureReason = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const stderr: unknown = (error as Error & { stderr?: unknown }).stderr;
  const text = stderr instanceof Buffer ? stderr.toString().trim() : '';
  return text === '' ? error.message : text;
};

/**
 * Scan one run in a child process. A `Failure` holds the reason the scan failed.
 * A string is the progress mark for a run that gave no result.
 */
const scanRun = (runDir: string): RunResult | Failure | string => {
  let out: string;
  try {
    out = execFileSync(process.execPath, [path.join(here, 'scan-one-run.js'), runDir], {
      maxBuffer: CHILD_OUTPUT_LIMIT,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).toString();
  } catch (error) {
    // Record why, rather than swallowing it: a run that could not be scanned is
    // missing evidence, and a validation that silently analyses nothing while
    // reporting success is worse than one that fails.
    return { runDir, reason: failureReason(error) };
  }
  const parsed = parseScanOutput<ScannedRun>(out);
  if (!parsed.ok) return parsed.mark;
  const scanned = parsed.value;
  return {
    ...scanned,
    completed: COMPLETED.has(scanned.outcome),
    navDeadEnd: NAV_DEADEND.has(scanned.outcome),
  };
};

const scanAll = (runs: readonly string[]): { perRun: RunResult[]; failures: Failure[] } => {
  const perRun: RunResult[] = [];
  const failures: Failure[] = [];
  process.stdout.write(`scanning ${runs.length} runs`);
  for (const runDir of runs) {
    const result = scanRun(runDir);
    if (typeof result === 'string') {
      process.stdout.write(result);
    } else if ('reason' in result) {
      failures.push(result);
      process.stdout.write('x');
    } else {
      perRun.push(result);
      process.stdout.write('.');
    }
  }
  process.stdout.write('\n');
  return { perRun, failures };
};

/** Per-stage rule prevalence: how many runs fire each rule on each stage. */
const stagePrevalence = (runs: readonly RunResult[]): Record<string, Counts> => {
  const prevalence: Record<string, Counts> = {};
  for (const run of runs) {
    for (const [stage, rules] of Object.entries(run.byStage)) {
      const counts = (prevalence[stage] ??= {});
      for (const id of Object.keys(rules)) add(counts, id);
    }
  }
  return prevalence;
};

/**
 * Hard-violation prevalence: how many real-site runs have at least one VIOLATION
 * of each rule (the claims that must be right), and the total violation nodes.
 */
const violationPrevalence = (runs: readonly RunResult[]): Record<string, ViolationTally> => {
  const prevalence: Record<string, ViolationTally> = {};
  for (const run of runs) {
    for (const [id, nodes] of Object.entries(run.violationRules)) {
      const entry = (prevalence[id] ??= { runs: 0, nodes: 0 });
      entry.runs += 1;
      entry.nodes += nodes;
    }
  }
  return prevalence;
};

/** False-positive watch: rule findings on runs the agent COMPLETED. */
const falsePositiveWatch = (completed: readonly RunResult[]): Counts => {
  const findings: Counts = {};
  for (const run of completed) {
    for (const [id, nodes] of Object.entries(run.honeyguideRules)) add(findings, id, nodes);
  }
  return findings;
};

const summarize = (perRun: readonly RunResult[], failures: readonly Failure[]): Summary => {
  const realSite = perRun.filter((run) => !run.site.includes('localhost'));
  const completed = realSite.filter((run) => run.completed);
  return {
    agentOutputDir: AGENT_OUT,
    runsAnalyzed: perRun.length,
    realSiteRuns: realSite.length,
    outcomes: tally(realSite.map((run) => run.outcome)),
    coverage: {
      runsWhereAgentRecordedCustomCodes: realSite.filter(
        (run) => Object.keys(run.agentCodes).length > 0,
      ).length,
      runsWhereHoneyguideCaughtOne: realSite.filter((run) => run.overlap.length > 0).length,
      codeOverlap: tally(realSite.flatMap((run) => run.overlap)),
      gapsByCode: tally(realSite.flatMap((run) => run.agentOnly)),
    },
    stagePrevalence: stagePrevalence(realSite),
    violationPrevalence: violationPrevalence(realSite),
    falsePositiveWatch: {
      completedRuns: completed.length,
      findingsByRule: falsePositiveWatch(completed),
    },
    runsFailed: failures.length,
    failures: failures.slice(0, FAILURES_KEPT),
  };
};

const printSummary = (summary: Summary): void => {
  const { coverage } = summary;
  console.log(
    `\nHoneyguide ↔ agent validation. ${summary.runsAnalyzed} runs (${summary.realSiteRuns} real-site)`,
  );
  console.log(`  outcomes: ${JSON.stringify(summary.outcomes)}`);
  console.log(
    `  Honeyguide caught ≥1 agent-specific barrier: ${coverage.runsWhereHoneyguideCaughtOne}/${coverage.runsWhereAgentRecordedCustomCodes} runs`,
  );
  console.log(
    `  confirmations: ${JSON.stringify(coverage.codeOverlap)}   gaps (agent-specific, Honeyguide missed): ${JSON.stringify(coverage.gapsByCode)}`,
  );
  console.log(
    '\n  HARD VIOLATIONS only: runs firing / total nodes (the claims that must be right):',
  );
  const violations = Object.entries(summary.violationPrevalence).sort(
    ([, left], [, right]) => right.runs - left.runs,
  );
  for (const [id, entry] of violations) {
    console.log(
      `   ${id.replace('honeyguide-', '').padEnd(30)} ${entry.runs} runs / ${entry.nodes} nodes`,
    );
  }
  console.log('\n  Rule prevalence by stage (any finding, runs firing):');
  for (const stage of STAGES) {
    const counts = summary.stagePrevalence[stage];
    if (counts) console.log(`   ${stage.padEnd(15)} ${JSON.stringify(counts)}`);
  }
  console.log(`\n  report: ${path.join(OUT_DIR, 'validation.md')}`);
};

const stageRow = (stage: string, counts: Counts): string => {
  const cells = Object.entries(counts)
    .sort(([, left], [, right]) => right - left)
    .map(([id, runs]) => `${id.replace('honeyguide-', '')}:${runs}`)
    .join(', ');
  return `| ${stage} | ${cells} |`;
};

const renderMd = (summary: Summary): string => {
  const stageRows = STAGES.flatMap((stage) => {
    const counts = summary.stagePrevalence[stage];
    return counts ? [stageRow(stage, counts)] : [];
  }).join('\n');
  const { coverage, falsePositiveWatch: watch } = summary;
  return `# Honeyguide ↔ Agent Validation (deep corpus)

Honeyguide's static findings vs. the checkout-agent's real runs, scanned per-run in isolated
processes. Judged only on **agent-specific** barriers (axe-covered ones excluded).
Source: \`${summary.agentOutputDir}\`

## Summary
- Runs: **${summary.runsAnalyzed}** (${summary.realSiteRuns} real-site)
- Outcomes: \`${JSON.stringify(summary.outcomes)}\`
- Honeyguide caught ≥1 agent-specific barrier in **${coverage.runsWhereHoneyguideCaughtOne}/${coverage.runsWhereAgentRecordedCustomCodes}** runs that recorded any
- Confirmations: \`${JSON.stringify(coverage.codeOverlap)}\` · Gaps: \`${JSON.stringify(coverage.gapsByCode)}\`

## Rule prevalence by checkout stage (number of runs firing each rule)
| Stage | Rules (runs firing) |
|---|---|
${stageRows}

## False-positive watch
Across **${watch.completedRuns}** runs the agent COMPLETED (reached payment),
Honeyguide still flagged: \`${JSON.stringify(watch.findingsByRule)}\`. These merit a
look: findings on a flow the agent finished may be incidental (off the happy path) or false positives.
`;
};

const firstError = (failures: readonly Failure[]): string =>
  failures[0] ? `\n  first error: ${failures[0].reason}` : '';

/**
 * A validation that analysed nothing, or that lost most of its corpus to
 * errors, has not validated anything. Automation must see that as a failure.
 */
const usabilityError = (
  runs: readonly string[],
  perRun: readonly RunResult[],
  failures: readonly Failure[],
): string | null => {
  if (perRun.length === 0) {
    return `\nAnalysed 0 of ${runs.length} runs; ${failures.length} failed to scan.${firstError(failures)}`;
  }
  if (failures.length > runs.length / 2) {
    return `\n${failures.length} of ${runs.length} runs failed to scan; the sample is not usable.${firstError(failures)}`;
  }
  const snapshotsScanned = perRun.reduce((total, run) => total + run.snapshots, 0);
  if (snapshotsScanned === 0) {
    return (
      `\nAnalysed ${perRun.length} run(s) but found 0 captured DOM snapshots in them.` +
      '\nNothing was measured, so there is no validation result.'
    );
  }
  return null;
};

const main = (): void => {
  const runs = findRuns(AGENT_OUT);
  if (runs.length === 0) {
    console.error(
      `No runs with a report.json under ${AGENT_OUT}.\n` +
        'This validation reads a corpus of captured agent runs that is not part of\n' +
        'this repository. See docs/validation.md for what it expects.',
    );
    process.exit(1);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const { perRun, failures } = scanAll(runs);
  const summary = summarize(perRun, failures);
  fs.writeFileSync(
    path.join(OUT_DIR, 'validation.json'),
    JSON.stringify({ summary, perRun }, null, 2),
  );
  fs.writeFileSync(path.join(OUT_DIR, 'validation.md'), renderMd(summary));
  printSummary(summary);

  const error = usabilityError(runs, perRun, failures);
  if (error !== null) {
    console.error(error);
    process.exit(1);
  }
  if (failures.length > 0) {
    console.error(`\nNote: ${failures.length} of ${runs.length} runs failed to scan.`);
  }
};

main();
