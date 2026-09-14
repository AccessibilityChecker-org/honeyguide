#!/usr/bin/env node
/**
 * Honeyguide ↔ agent validation loop (orchestrator).
 *
 * Correlates Honeyguide's STATIC predictions against the checkout-agent's REAL behavioral
 * outcomes. Each run is scanned in its own child process (scripts/scan-one-run.js) so
 * jsdom's memory is reclaimed per run: scanning hundreds of large real DOMs in one
 * process OOMs.
 *
 * Findings are split by source: Honeyguide is judged ONLY on agent-specific ("custom")
 * barriers, never on ones axe-core already covers.
 *
 * Usage: node scripts/validate-against-agent.js [agent-output-dir]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const AGENT_OUT =
  process.argv[2] || path.resolve(here, '../../agent-accessibility/study/checkout-agent/output');
const OUT_DIR = path.resolve(here, '../validation');
fs.mkdirSync(OUT_DIR, { recursive: true });
const NAV_DEADEND = new Set(['CHECKOUT_UNAVAILABLE', 'BLOCKED_A11Y']);
const COMPLETED = new Set(['SUCCESS_REACHED_PAYMENT', 'SUCCESS_PAYMENT_SUBMITTED']);

function findRuns(root) {
  const runs = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (fs.existsSync(path.join(p, 'report.json'))) runs.push(p);
        else walk(p);
      }
    }
  };
  try {
    walk(root);
  } catch {
    /* none */
  }
  return runs;
}

const runs = findRuns(AGENT_OUT);
if (runs.length === 0) {
  console.error(
    `No runs with a report.json under ${AGENT_OUT}.\n` +
      'This validation reads a corpus of captured agent runs that is not part of\n' +
      'this repository. See docs/validation.md for what it expects.',
  );
  process.exit(1);
}

const perRun = [];
const failures = [];
process.stdout.write(`scanning ${runs.length} runs`);
for (const runDir of runs) {
  let out;
  try {
    out = execFileSync(process.execPath, [path.join(here, 'scan-one-run.js'), runDir], {
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).toString();
  } catch (error) {
    // Record why, rather than swallowing it: a run that could not be scanned is
    // missing evidence, and a validation that silently analyses nothing while
    // reporting success is worse than one that fails.
    failures.push({ runDir, reason: error.stderr?.toString().trim() || error.message });
    process.stdout.write('x');
    continue;
  }
  let r;
  try {
    r = JSON.parse(out);
  } catch {
    process.stdout.write('?');
    continue;
  }
  if (!r) {
    process.stdout.write('-');
    continue;
  }
  r.completed = COMPLETED.has(r.outcome);
  r.navDeadEnd = NAV_DEADEND.has(r.outcome);
  perRun.push(r);
  process.stdout.write('.');
}
process.stdout.write('\n');

// ---- aggregate ----
const realSite = perRun.filter((r) => !/localhost/.test(r.site));
const gapTally = {},
  overlapTally = {};
for (const r of realSite) {
  for (const c of r.agentOnly) gapTally[c] = (gapTally[c] || 0) + 1;
  for (const c of r.overlap) overlapTally[c] = (overlapTally[c] || 0) + 1;
}
// per-stage rule prevalence: how many runs fire each rule on each stage
const stagePrev = {}; // stage -> ruleId -> runs firing
for (const r of realSite) {
  for (const [stage, rules] of Object.entries(r.byStage || {})) {
    stagePrev[stage] = stagePrev[stage] || {};
    for (const id of Object.keys(rules)) stagePrev[stage][id] = (stagePrev[stage][id] || 0) + 1;
  }
}
// hard-violation prevalence: how many real-site runs have >=1 VIOLATION of each rule
// (the claims that must be right), and total violation nodes.
const violationPrev = {};
for (const r of realSite) {
  for (const [id, n] of Object.entries(r.violationRules || {})) {
    violationPrev[id] = violationPrev[id] || { runs: 0, nodes: 0 };
    violationPrev[id].runs += 1;
    violationPrev[id].nodes += n;
  }
}

// false-positive watch: rule findings on runs the agent COMPLETED
const fpWatch = {};
for (const r of realSite.filter((r) => r.completed)) {
  for (const [id, n] of Object.entries(r.honeyguideRules || {}))
    fpWatch[id] = (fpWatch[id] || 0) + n;
}

const summary = {
  agentOutputDir: AGENT_OUT,
  runsAnalyzed: perRun.length,
  realSiteRuns: realSite.length,
  outcomes: tally(realSite.map((r) => r.outcome)),
  coverage: {
    runsWhereAgentRecordedCustomCodes: realSite.filter((r) => Object.keys(r.agentCodes).length)
      .length,
    runsWhereHoneyguideCaughtOne: realSite.filter((r) => r.overlap.length).length,
    codeOverlap: overlapTally,
    gapsByCode: gapTally,
  },
  stagePrevalence: stagePrev,
  violationPrevalence: violationPrev,
  falsePositiveWatch: {
    completedRuns: realSite.filter((r) => r.completed).length,
    findingsByRule: fpWatch,
  },
};
summary.runsFailed = failures.length;
summary.failures = failures.slice(0, 20);

fs.writeFileSync(
  path.join(OUT_DIR, 'validation.json'),
  JSON.stringify({ summary, perRun }, null, 2),
);
fs.writeFileSync(path.join(OUT_DIR, 'validation.md'), renderMd(summary));

console.log(
  `\nHoneyguide ↔ agent validation. ${perRun.length} runs (${realSite.length} real-site)`,
);
console.log(`  outcomes: ${JSON.stringify(summary.outcomes)}`);
console.log(
  `  Honeyguide caught ≥1 agent-specific barrier: ${summary.coverage.runsWhereHoneyguideCaughtOne}/${summary.coverage.runsWhereAgentRecordedCustomCodes} runs`,
);
console.log(
  `  confirmations: ${JSON.stringify(overlapTally)}   gaps (agent-specific, Honeyguide missed): ${JSON.stringify(gapTally)}`,
);
console.log('\n  HARD VIOLATIONS only: runs firing / total nodes (the claims that must be right):');
for (const [id, v] of Object.entries(violationPrev).sort((a, b) => b[1].runs - a[1].runs)) {
  console.log(`   ${id.replace('honeyguide-', '').padEnd(30)} ${v.runs} runs / ${v.nodes} nodes`);
}
console.log('\n  Rule prevalence by stage (any finding, runs firing):');
for (const stage of ['home', 'product', 'cart', 'checkout_entry', 'forms_filled', 'payment_form']) {
  if (stagePrev[stage]) console.log(`   ${stage.padEnd(15)} ${JSON.stringify(stagePrev[stage])}`);
}
console.log(`\n  report: ${path.join(OUT_DIR, 'validation.md')}`);

function tally(a) {
  const o = {};
  for (const x of a) o[x] = (o[x] || 0) + 1;
  return o;
}

function renderMd(s) {
  const stageRows = ['home', 'product', 'cart', 'checkout_entry', 'forms_filled', 'payment_form']
    .filter((st) => s.stagePrevalence[st])
    .map(
      (st) =>
        `| ${st} | ${Object.entries(s.stagePrevalence[st])
          .sort((a, b) => b[1] - a[1])
          .map(([id, n]) => `${id.replace('honeyguide-', '')}:${n}`)
          .join(', ')} |`,
    )
    .join('\n');
  return `# Honeyguide ↔ Agent Validation (deep corpus)

Honeyguide's static findings vs. the checkout-agent's real runs, scanned per-run in isolated
processes. Judged only on **agent-specific** barriers (axe-covered ones excluded).
Source: \`${s.agentOutputDir}\`

## Summary
- Runs: **${s.runsAnalyzed}** (${s.realSiteRuns} real-site)
- Outcomes: \`${JSON.stringify(s.outcomes)}\`
- Honeyguide caught ≥1 agent-specific barrier in **${s.coverage.runsWhereHoneyguideCaughtOne}/${s.coverage.runsWhereAgentRecordedCustomCodes}** runs that recorded any
- Confirmations: \`${JSON.stringify(s.coverage.codeOverlap)}\` · Gaps: \`${JSON.stringify(s.coverage.gapsByCode)}\`

## Rule prevalence by checkout stage (number of runs firing each rule)
| Stage | Rules (runs firing) |
|---|---|
${stageRows}

## False-positive watch
Across **${s.falsePositiveWatch.completedRuns}** runs the agent COMPLETED (reached payment),
Honeyguide still flagged: \`${JSON.stringify(s.falsePositiveWatch.findingsByRule)}\`. These merit a
look: findings on a flow the agent finished may be incidental (off the happy path) or false positives.
`;
}

// A validation that analysed nothing, or that lost most of its corpus to
// errors, has not validated anything. Automation must see that as a failure.
if (perRun.length === 0) {
  console.error(
    `\nAnalysed 0 of ${runs.length} runs; ${failures.length} failed to scan.` +
      (failures[0] ? `\n  first error: ${failures[0].reason}` : ''),
  );
  process.exit(1);
}
if (failures.length > runs.length / 2) {
  console.error(
    `\n${failures.length} of ${runs.length} runs failed to scan; the sample is not usable.` +
      (failures[0] ? `\n  first error: ${failures[0].reason}` : ''),
  );
  process.exit(1);
}
const snapshotsScanned = perRun.reduce((total, run) => total + (run.snapshots ?? 0), 0);
if (snapshotsScanned === 0) {
  console.error(
    `\nAnalysed ${perRun.length} run(s) but found 0 captured DOM snapshots in them.` +
      '\nNothing was measured, so there is no validation result.',
  );
  process.exit(1);
}
if (failures.length > 0) {
  console.error(`\nNote: ${failures.length} of ${runs.length} runs failed to scan.`);
}
