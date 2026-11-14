/**
 * The output of `honeyguide explain` and `honeyguide verify`.
 *
 * `explain` prints text of the package only. `verify` prints the evidence of
 * a check, which quotes the site, so `main` makes it printable first.
 */

import { CHECKS, GUIDANCE, audiencesFor, checkImpact } from '../readiness/index.js';
import type {
  CheckDefinition,
  CheckStatus,
  CheckVerification,
  CodeSample,
  ReadinessCheck,
} from '../readiness/types.js';
import { BOLD, DIM, GREEN, RED, YELLOW } from './ansi.js';
import { EXIT } from './args.js';

export type Paint = (code: string, text: string) => string;

/** `parseExplainArgs` and `parseVerifyArgs` accept only an id of the registry. */
function definitionOf(checkId: string): CheckDefinition {
  const definition = CHECKS.find((check) => check.id === checkId);
  if (definition === undefined) throw new TypeError(`no check has the id ${checkId}`);
  return definition;
}

/** The `--json` document of `honeyguide explain`. */
export function explainDocument(checkId: string): Readonly<Record<string, unknown>> {
  const { id, name, category, bucket, weight, remediation } = definitionOf(checkId);
  return {
    id,
    name,
    category,
    bucket,
    weight,
    impact: checkImpact(weight, bucket),
    audiences: audiencesFor(id),
    remediation,
    guidance: GUIDANCE[id] ?? null,
  };
}

function sampleLines(heading: string, sample: CodeSample | undefined, paint: Paint): string[] {
  if (sample === undefined) return [];
  const code = sample.code.split('\n').map((line) => `    ${line}`);
  return ['', `  ${paint(BOLD, `${heading}: ${sample.label}`)}`, ...code];
}

/** The text of `honeyguide explain`: what the check tests, and how to fix a failure. */
export function explainLines(checkId: string, paint: Paint): string[] {
  const { id, name, category, bucket, weight, remediation } = definitionOf(checkId);
  const guidance = GUIDANCE[id];
  const facts = `${category} · ${bucket} · weight ${weight} · ${checkImpact(weight, bucket)} impact`;
  const lines = ['', `  ${paint(BOLD, name)}  ${paint(DIM, id)}`, `  ${paint(DIM, facts)}`];
  if (guidance === undefined) return [...lines, '', `  ${remediation}`, ''];

  const steps = guidance.steps.map((step, index) => `    ${index + 1}. ${step}`);
  lines.push('', `  ${guidance.problem}`, `  ${guidance.meaning}`);
  lines.push('', `  ${paint(BOLD, 'Fix')}`, `    ${remediation}`, ...steps);
  lines.push(...sampleLines('Good', guidance.good, paint));
  lines.push(...sampleLines('Bad', guidance.bad, paint), '');
  if (guidance.docs !== undefined) {
    lines.push(`  ${paint(DIM, `Docs: ${guidance.docs.label}, ${guidance.docs.url}`)}`);
  }
  if (guidance.standards.length > 0) {
    lines.push(`  ${paint(DIM, `Standards: ${guidance.standards.join(', ')}`)}`);
  }
  return [...lines, ''];
}

const STATUS_STYLE: Readonly<Record<CheckStatus, readonly [colour: string, icon: string]>> = {
  pass: [GREEN, '✓'],
  partial: [YELLOW, '~'],
  fail: [RED, '✗'],
  na: [DIM, '·'],
};

function statusWord(check: ReadinessCheck): string {
  if (check.unmeasured === true) return 'not measured';
  return check.status === 'na' ? 'does not apply' : check.status;
}

/** The text of `honeyguide verify`. The strings of `result` must be printable. */
export function verificationLines(result: CheckVerification, paint: Paint): string[] {
  const { check, site, finalUrl, requestsMade } = result;
  const [colour, icon] = STATUS_STYLE[check.status];
  const lines = ['', `  ${paint(BOLD, site)}`];
  if (finalUrl !== new URL(site).href) lines.push(`  ${paint(DIM, `redirected to ${finalUrl}`)}`);
  lines.push(
    `  ${paint(colour, `${icon} ${check.name}: ${statusWord(check)}`)}  ${paint(DIM, check.id)}`,
    `    ${paint(DIM, check.evidence)}`,
  );
  if (check.remediation !== undefined) {
    lines.push('', `    ${paint(BOLD, check.problem ?? check.name)}`, `    ${check.remediation}`);
    lines.push(`    ${paint(DIM, `Each step: honeyguide explain ${check.id}`)}`);
  }
  const requests = `${requestsMade} request${requestsMade === 1 ? '' : 's'}`;
  return [...lines, '', `  ${paint(DIM, requests)}`, ''];
}

/**
 * The exit code of `honeyguide verify`. A check that does not apply to the
 * site has nothing to fix. An unmeasured check gave no answer.
 */
export function verificationExit(check: ReadinessCheck): number {
  if (check.unmeasured === true) return EXIT.incomplete;
  return check.status === 'fail' || check.status === 'partial' ? EXIT.gateFailed : EXIT.ok;
}
