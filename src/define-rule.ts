/**
 * Rule definition: a descriptor that the Honeyguide engine or the axe adapter runs. `matches` and
 * `evaluate` must use only DOM APIs, so they run in a browser and in jsdom.
 */

import type { AgentImpact, AxeImpact } from './severity.js';
import { toAxeImpact } from './severity.js';

/** The tag and the id prefix of each Honeyguide rule. */
export const HONEYGUIDE_TAG = 'honeyguide';

/** The structured facts that a rule attaches to a finding. Messages interpolate them. */
export type RuleData = Readonly<Record<string, string | number | boolean | null | undefined>>;

/** The `this` that both engines give to `matches` and `evaluate`. */
export interface RuleContext {
  data(value: RuleData): void;
  relatedNodes(nodes: readonly Element[]): void;
}

/** true = pass, false = violation, undefined = needs review. */
export type RuleVerdict = boolean | undefined;

export interface RuleMessages {
  readonly pass: string;
  readonly fail: string;
  readonly incomplete: string;
}

export interface RuleDefinitionInput {
  /** The id without the `honeyguide-` prefix. */
  readonly id: string;
  readonly name?: string;
  readonly agentImpact: AgentImpact;
  /** The WCAG criterion that the rule restates, if one exists. */
  readonly wcag?: string | null;
  /** The failure-mode code of Honeyguide, if the rule has one. */
  readonly failureCode?: string | null;
  readonly description?: string;
  readonly help?: string;
  readonly rationale: string;
  readonly remediation: string;
  readonly references?: readonly string[];
  readonly selector: string;
  readonly matches?: (node: Element) => boolean;
  readonly evaluate: (this: RuleContext, node: Element) => RuleVerdict;
  readonly messages?: Partial<RuleMessages>;
  /** Also evaluate elements outside the accessibility tree: a hidden `<html>` is still the page. */
  readonly includeHidden?: boolean;
}

/** A rule with its defaults. Both engines run this. */
export interface Rule {
  readonly id: string;
  readonly name: string;
  readonly agentImpact: AgentImpact;
  readonly axeImpact: AxeImpact;
  readonly wcag: string | null;
  readonly failureCode: string | null;
  readonly description: string;
  readonly help: string;
  readonly helpUrl: string;
  readonly rationale: string;
  readonly remediation: string;
  readonly references: readonly string[];
  readonly tags: readonly string[];
  readonly selector: string;
  readonly matches: ((node: Element) => boolean) | null;
  readonly evaluate: (this: RuleContext, node: Element) => RuleVerdict;
  readonly messages: RuleMessages;
  readonly includeHidden: boolean;
}

/** The metadata of a rule: each part except the executable parts. */
export type RuleMeta = Omit<
  Rule,
  'selector' | 'matches' | 'evaluate' | 'messages' | 'tags' | 'axeImpact' | 'includeHidden'
>;

const DOCS_BASE = 'https://github.com/AccessibilityChecker-org/honeyguide/blob/main/docs/rules';

export function defineRule(definition: RuleDefinitionInput): Rule {
  const id = `${HONEYGUIDE_TAG}-${definition.id}`;
  const name = definition.name ?? titleize(definition.id);
  const help = definition.help ?? firstSentence(definition.remediation);

  return {
    id,
    name,
    agentImpact: definition.agentImpact,
    axeImpact: toAxeImpact(definition.agentImpact),
    wcag: definition.wcag ?? null,
    failureCode: definition.failureCode ?? null,
    description: definition.description ?? describeRule(name, definition.failureCode),
    help,
    helpUrl: `${DOCS_BASE}/${id}.md`,
    rationale: definition.rationale,
    remediation: definition.remediation,
    references: definition.references ?? [],
    tags: buildTags(definition.wcag),
    selector: definition.selector,
    matches: definition.matches ?? null,
    evaluate: definition.evaluate,
    messages: resolveMessages(definition.messages, help),
    includeHidden: definition.includeHidden === true,
  };
}

function describeRule(name: string, failureCode: string | null | undefined): string {
  const suffix = failureCode == null ? '' : ` (${failureCode})`;
  return `${name}: a barrier that can stop an AI agent${suffix}.`;
}

function buildTags(wcag: string | null | undefined): string[] {
  const tags = [HONEYGUIDE_TAG, 'cat.agent'];
  if (wcag != null) tags.push('wcag-related');
  return tags;
}

function resolveMessages(messages: Partial<RuleMessages> | undefined, help: string): RuleMessages {
  return {
    pass: messages?.pass ?? 'Element is operable by agents.',
    fail: messages?.fail ?? help,
    incomplete:
      messages?.incomplete ?? 'Honeyguide could not determine this automatically: review manually.',
  };
}

/** Fill the `{{token}}` placeholders of a message, or use `fallback` when a value is missing. */
export function formatMessage(template: string, data: RuleData, fallback: string): string {
  const filled = template.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => {
    const value = data[key];
    return value == null ? whole : String(value);
  });
  return UNFILLED_TOKEN.test(filled) ? fallback : filled;
}

/** Not global: a global regexp keeps `lastIndex` between calls. */
const UNFILLED_TOKEN = /\{\{\w+\}\}/;

function titleize(id: string): string {
  return id.replace(/-/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function firstSentence(text: string): string {
  const match = /^[^.]*\./.exec(text);
  return (match === null ? text : match[0]).trim();
}
