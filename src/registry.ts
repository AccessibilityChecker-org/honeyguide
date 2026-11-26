/** The rule registry. The engine and the axe adapter use the same descriptors. */

import type { Rule, RuleMeta } from './define-rule.js';
import { agentBlockingCaptcha } from './rules/agent-blocking-captcha.js';
import { ambiguousControlName } from './rules/ambiguous-control-name.js';
import { canvasNoFallback } from './rules/canvas-no-fallback.js';
import { clientRenderedShell } from './rules/client-rendered-shell.js';
import { disclosureMissingExpanded } from './rules/disclosure-missing-expanded.js';
import { inputMissingAutocomplete } from './rules/input-missing-autocomplete.js';
import { nonsemanticControl } from './rules/nonsemantic-control.js';
import { pointerOnlyInteraction } from './rules/pointer-only-interaction.js';

/** All rules, in a stable order. */
export const rules: readonly Rule[] = [
  nonsemanticControl,
  ambiguousControlName,
  disclosureMissingExpanded,
  inputMissingAutocomplete,
  canvasNoFallback,
  pointerOnlyInteraction,
  agentBlockingCaptcha,
  clientRenderedShell,
];

/** The rules by id. */
export const ruleById: ReadonlyMap<string, Rule> = new Map(rules.map((rule) => [rule.id, rule]));

function toMeta(rule: Rule): RuleMeta {
  return {
    id: rule.id,
    name: rule.name,
    agentImpact: rule.agentImpact,
    wcag: rule.wcag,
    failureCode: rule.failureCode,
    description: rule.description,
    help: rule.help,
    helpUrl: rule.helpUrl,
    rationale: rule.rationale,
    remediation: rule.remediation,
    references: rule.references,
  };
}

/** The rule metadata without the executable parts, as a list and as a map by id. */
export const meta: readonly RuleMeta[] = rules.map(toMeta);
/** The rule metadata by id. */
export const metaById: ReadonlyMap<string, RuleMeta> = new Map(
  meta.map((entry) => [entry.id, entry]),
);
