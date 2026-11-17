#!/usr/bin/env node
/**
 * Generate the docs of each rule (docs/rules/<id>.md) and the shared rule table
 * (docs/rules/README.md) from the rule registry. Reads the compiled registry, so the docs describe
 * the published rules. Run: npm run docs
 */
import fs from 'node:fs';
import path from 'node:path';
import { meta, rules } from '../dist/registry.js';

const root = path.resolve(import.meta.dirname, '..');
const rulesDir = path.join(root, 'docs', 'rules');
fs.mkdirSync(rulesDir, { recursive: true });

/**
 * The rules that only report needs-review. A rule that can report a violation defines its own `fail`
 * message; a rule without one has the default `fail` text, which is its `help`.
 */
const reviewOnly = new Set(
  rules.filter((rule) => rule.messages.fail === rule.help).map((rule) => rule.id),
);

/** The result type of a rule, for the "Result type" section of its page. */
const resultKind = (m) =>
  reviewOnly.has(m.id)
    ? 'needs review (incomplete)'
    : 'violations (and needs-review on ambiguous cases)';

/** The text of a table cell for a rule without a taxonomy code or a related WCAG criterion. */
const EMPTY_CELL = 'none';

const IMPACT_BADGE = {
  blocker: '🛑 blocker',
  serious: '🟠 serious',
  moderate: '🟡 moderate',
  advisory: '🔵 advisory',
};

for (const m of meta) {
  const md = `# ${m.id}

**${m.name}**. ${IMPACT_BADGE[m.agentImpact] || m.agentImpact}
${m.wcag ? `\n> Related WCAG: ${m.wcag}` : ''}${m.failureCode ? ` · Honeyguide taxonomy: ${m.failureCode}` : ''}

## What it checks
${m.description}

## Why it matters to agents
${m.rationale}

## How to fix it
${m.remediation}

## Result type
This rule reports **${resultKind(m)}**.

${m.references.length ? `## References\n${m.references.map((r) => `- ${r}`).join('\n')}\n` : ''}
---
_Part of [Honeyguide](../../README.md): agent-accessibility rules for AI agents. Generated from the rule registry; edit \`src/rules/${m.id.replace('honeyguide-', '')}.ts\`, not this file._
`;
  fs.writeFileSync(path.join(rulesDir, `${m.id}.md`), md);
}

// shared table
const rows = meta
  .map(
    (m) =>
      `| [\`${m.id}\`](${m.id}.md) | ${IMPACT_BADGE[m.agentImpact]} | ${m.failureCode || EMPTY_CELL} | ${m.wcag || EMPTY_CELL} | ${m.description.replace(/\|/g, '/')} |`,
  )
  .join('\n');
const table = `# Honeyguide rules

${meta.length} rules. Each detects an **AI-agent** barrier that conformance tooling does not cover.

| Rule | Agent impact | Taxonomy | Related WCAG | What it checks |
|---|---|---|---|---|
${rows}

Impact legend: 🛑 blocker · 🟠 serious · 🟡 moderate · 🔵 advisory (see [SPEC.md](../../SPEC.md#agent-impact-model)).
`;
fs.writeFileSync(path.join(rulesDir, 'README.md'), table);

console.log(`Generated ${meta.length} rule docs + index in docs/rules/`);
