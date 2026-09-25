/**
 * Rule definition: an engine-neutral descriptor executed either by Honeyguide's
 * own core (src/core/engine.ts) or, through the optional adapter, by axe-core.
 *
 * A rule's `evaluate` returns true (pass), false (violation) or undefined
 * (needs review). Inside it, `this.data()` attaches structured data to the
 * finding and `this.relatedNodes()` links other elements; both engines supply a
 * compatible `this` and both keep what it records — Honeyguide's core reports
 * related elements as CSS paths in `node.relatedTargets`, axe keeps them as
 * element references. Keep `matches` and `evaluate` dependent only on DOM APIs
 * present on the node, so they run unchanged in a browser and in jsdom.
 */

import type { AgentImpact, AxeImpact } from './severity.js';
import { toAxeImpact } from './severity.js';

export const HONEYGUIDE_TAG = 'honeyguide';

/** Structured facts a rule attaches to a finding, interpolated into messages. */
export type RuleData = Readonly<Record<string, string | number | boolean | null | undefined>>;

/** The `this` both engines provide to `matches` and `evaluate`. */
export interface RuleContext {
  data(value: RuleData): void;
  relatedNodes(nodes: readonly Element[]): void;
}

/** true = pass, false = violation, undefined = needs review. */
export type RuleVerdict = boolean | undefined;

export type RuleOptions = Readonly<Record<string, unknown>>;

export interface RuleMessages {
  readonly pass: string;
  readonly fail: string;
  readonly incomplete: string;
}

export interface RuleDefinitionInput {
  /** Bare id, without the `honeyguide-` prefix. */
  readonly id: string;
  readonly name?: string;
  readonly agentImpact: AgentImpact;
  /** The WCAG criterion this restates, when there is one. */
  readonly wcag?: string | null;
  /** Honeyguide's own failure-mode code, when the rule has one. */
  readonly failureCode?: string | null;
  readonly description?: string;
  readonly help?: string;
  readonly rationale: string;
  readonly remediation: string;
  readonly references?: readonly string[];
  readonly selector: string;
  readonly matches?: (node: Element) => boolean;
  readonly evaluate: (this: RuleContext, node: Element, options: RuleOptions) => RuleVerdict;
  readonly options?: RuleOptions;
  readonly enabled?: boolean;
  readonly messages?: Partial<RuleMessages>;
  /**
   * Evaluate elements that are outside the accessibility tree too.
   *
   * Off by default: a control nobody can see or reach is not a barrier, and
   * reporting a `display: none` menu item as a blocker sent people to fix
   * menus that were closed. Page-level rules whose selector is `html` set this,
   * because an anti-flicker `<html style="display:none">` is still the page.
   */
  readonly includeHidden?: boolean;
}

/** A rule after defaults are filled in. This is what both engines execute. */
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
  readonly evaluate: (this: RuleContext, node: Element, options: RuleOptions) => RuleVerdict;
  readonly options: RuleOptions;
  readonly enabled: boolean;
  readonly messages: RuleMessages;
  readonly includeHidden: boolean;
}

/** The metadata half of a rule: everything except the executable parts. */
export type RuleMeta = Omit<
  Rule,
  | 'selector'
  | 'matches'
  | 'evaluate'
  | 'options'
  | 'enabled'
  | 'messages'
  | 'tags'
  | 'axeImpact'
  | 'includeHidden'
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
    options: definition.options ?? {},
    enabled: definition.enabled !== false,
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

/**
 * Fill `{{token}}` placeholders in a message from a rule's structured data.
 *
 * A rule that failed before recording its data leaves placeholders with nothing
 * to fill them, and template syntax must not reach a reader. When `fallback` is
 * given (the rule's own help text, which is a complete sentence saying the same
 * thing) an unresolved message is replaced by it rather than shipped raw.
 */
export function formatMessage(template: string, data: RuleData = {}, fallback = ''): string {
  const filled = template.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => {
    const value = data[key];
    return value == null ? whole : String(value);
  });
  if (fallback !== '' && UNFILLED_TOKEN.test(filled)) return fallback;
  return filled;
}

/** Deliberately not global: a global regexp carries `lastIndex` between calls. */
const UNFILLED_TOKEN = /\{\{\w+\}\}/;

function titleize(id: string): string {
  return id.replace(/-/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function firstSentence(text: string): string {
  const match = /^[^.]*\./.exec(text);
  return (match === null ? text : match[0]).trim();
}
