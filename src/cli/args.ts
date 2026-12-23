/**
 * Command-line argument parsing and the CI gate. `--fail-on` with a tier name compares tiers, with
 * the tier that the report shows, the readable floor included. Only a number compares the score.
 */

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { InvalidArgumentError } from '../errors.js';
import { CHECK_DEFINITIONS } from '../readiness/checks/registry.js';
import { TIER_ORDER, tierRank } from '../readiness/index.js';
import { DEFAULT_TIMEOUT_MS } from '../net/defaults.js';
import { DEFAULT_DEADLINE_MS } from '../readiness/limits.js';
import type { ReadinessReport, Tier } from '../readiness/report.js';

export type Gate =
  | { readonly kind: 'tier'; readonly tier: Tier }
  | { readonly kind: 'score'; readonly minimum: number };

/** What the scan prints on stdout. */
export type Format = (typeof FORMATS)[number];

const FORMATS = ['text', 'json', 'markdown', 'sarif'] as const;

/** The options that name a format without `--format`. */
const FORMAT_FLAGS = ['json', 'sarif'] as const;

export interface ParsedArgs {
  readonly target: string;
  readonly format: Format;
  /** True when `format` is `json`. */
  readonly json: boolean;
  /** Do not print the README badge after a text report. */
  readonly noBadge: boolean;
  readonly dom: boolean;
  readonly styleSheets: boolean;
  readonly probe: boolean;
  readonly probeAllowCrossOrigin: boolean;
  readonly probeCallUnknownTool: boolean;
  readonly uaProbes: boolean;
  readonly allowPrivateAddresses: boolean;
  readonly timeoutMs: number | undefined;
  readonly deadlineMs: number | undefined;
  readonly gate: Gate;
  /** The path of the `--baseline` report. */
  readonly baseline: string | undefined;
  /** Where `--json-file` writes the JSON report, as well as stdout. */
  readonly jsonFile: string | undefined;
  /** Where `--sarif-file` writes the SARIF log, as well as stdout. */
  readonly sarifFile: string | undefined;
}

/** The arguments of `honeyguide explain`. */
export interface ExplainArgs {
  readonly checkId: string;
  readonly json: boolean;
}

/** The arguments of `honeyguide verify`: the scan options that apply to one check. */
export interface VerifyArgs extends ParsedArgs {
  readonly checkId: string;
}

/** The options that `honeyguide verify` takes. Each other option is about the whole report. */
const VERIFY_FLAGS = ['json', 'no-ua-probes', 'allow-private-addresses', 'timeout', 'deadline'];

const BOOLEAN_FLAGS = [
  ...FORMAT_FLAGS,
  'dom',
  'no-badge',
  'no-style-sheets',
  'probe',
  'probe-cross-origin',
  'probe-error-contract',
  'no-ua-probes',
  'allow-private-addresses',
] as const;

const VALUE_FLAGS = [
  'fail-on',
  'timeout',
  'deadline',
  'baseline',
  'format',
  'json-file',
  'sarif-file',
] as const;

/** Each tier except the best one, which would fail each scan. */
const GATEABLE_TIERS = TIER_ORDER.filter((tier) => tier !== 'agent-ready').join(' | ');

/**
 * The exit codes are public: a change breaks the CI jobs of users. 1 and 2 follow `grep` and
 * `diff`. The other codes start at 20, clear of Node.js (1 to 14), `sysexits.h` (64 to 78) and the
 * shell (126 and up).
 */
export const EXIT = {
  ok: 0,
  gateFailed: 1,
  usage: 2,
  unreachable: 20,
  blocked: 21,
  incomplete: 22,
  /** 128 + 2, the code of a process that SIGINT stops. */
  interrupted: 130,
} as const;

export const USAGE = `usage: honeyguide <domain-or-url> [options]
       honeyguide explain <check-id> [--json]
       honeyguide verify <domain-or-url> <check-id> [options]

  explain <check-id>        print the guidance of one check. Sends no request
  verify <site> <check-id>  run one check, and exit 1 while the check fails. Takes
                            --json, --timeout, --deadline, --no-ua-probes and
                            --allow-private-addresses

  --json                    one JSON document on stdout: the report, or
                            { "error": { "code", "message", ... } } when there is none
  --format=<text|json|markdown|sarif>
                            what stdout holds (default: text). --format=json is --json.
                            markdown is for a coding assistant: each text of the site
                            is in a code block, 200 characters at most
  --sarif                   one SARIF 2.1.0 log on stdout, for a tool that shows findings
                            in a CI run: one result for each check that fails or passes
                            in part, and with --dom one for each element of a DOM rule
  --dom                     also run the DOM rules against the homepage HTML and its
                            style sheets (needs jsdom 31)
  --no-badge                leave out the README badge after a text report
  --no-style-sheets         with --dom, do not fetch the style sheets of the page
  --probe                   open a live MCP session and grade its contract
  --probe-cross-origin      let the probe follow MCP endpoints the target names
                            on other origins (off by default)
  --probe-error-contract    let the probe call a nonexistent tool to grade error
                            handling (off by default)
  --no-ua-probes            skip the five AI-user-agent homepage fetches
  --allow-private-addresses scan a host on a private network you control
  --timeout=<ms>            per-request timeout (default ${DEFAULT_TIMEOUT_MS})
  --deadline=<ms>           wall-clock limit for the whole scan (default ${DEFAULT_DEADLINE_MS})
  --fail-on=<tier|score>    exit 1 when the result lands in <tier> or worse, or
                            below a numeric score. Tiers: ${GATEABLE_TIERS}
                            (default: not-ready)
  --json-file=<path>        also write the --json report to a file, whatever the format
                            on stdout. The file works as a later --baseline
  --sarif-file=<path>       also write the SARIF log to a file, whatever the format on
                            stdout
  --baseline=<report.json>  compare with the --json report of an earlier scan, and
                            exit 1 when the score is lower
  --help                    this message

exit codes:
  ${EXIT.ok}   the scan finished and the --fail-on gate passed
  ${EXIT.gateFailed}   the --fail-on gate failed, or the score is lower than the --baseline score,
      or the check of verify fails
  ${EXIT.usage}   a wrong argument, or a target that honeyguide does not scan
  ${EXIT.unreachable}  the site gave no answer (DNS, connection, timeout, HTTP 429)
  ${EXIT.blocked}  the site blocked the scanner (HTTP 401 or 403, a bot challenge, or a
      consent or login page on another site)
  ${EXIT.incomplete}  the scan did not finish (deadline, budget, or an internal error), or a
      limit stopped the --dom phase
  ${EXIT.interrupted} the user stopped the scan (Ctrl-C)`;

/**
 * Parse argv.
 *
 * @throws {InvalidArgumentError} on an unknown flag, a missing target, or a flag value that is out
 * of range. An ignored misspelled flag would leave a CI gate open.
 */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const { flags, positional } = readArguments(argv);
  const target = positional[0];
  if (target === undefined || target === '') {
    throw new InvalidArgumentError(`no site given.\n\n${USAGE}`);
  }
  if (positional.length > 1) {
    throw new InvalidArgumentError(
      `honeyguide scans one site at a time, received ${positional.length}: ${positional.join(', ')}`,
    );
  }

  return scanArgs(target, flags);
}

/**
 * Parse the arguments after `explain`.
 *
 * @throws {InvalidArgumentError} on an option other than `--json`, and when
 *         the arguments do not name one check.
 */
export function parseExplainArgs(argv: readonly string[]): ExplainArgs {
  const { flags, positional } = readArguments(argv);
  assertOnly(flags, ['json'], 'explain');
  const [checkId, ...others] = positional;
  if (checkId === undefined || others.length > 0) {
    throw new InvalidArgumentError(
      `honeyguide explain needs one check id: honeyguide explain <check-id>. ${CHECK_IDS}`,
    );
  }
  assertCheckId(checkId);
  return { checkId, json: flags.has('json') };
}

/**
 * Parse the arguments after `verify`.
 *
 * @throws {InvalidArgumentError} on an option that is about the whole report,
 *         and when the arguments do not name one site and one check.
 */
export function parseVerifyArgs(argv: readonly string[]): VerifyArgs {
  const { flags, positional } = readArguments(argv);
  assertOnly(flags, VERIFY_FLAGS, 'verify');
  const [target, checkId, ...others] = positional;
  if (target === undefined || checkId === undefined || others.length > 0) {
    throw new InvalidArgumentError(
      'honeyguide verify needs a site and one check id: ' +
        `honeyguide verify <domain-or-url> <check-id>. ${CHECK_IDS}`,
    );
  }
  assertCheckId(checkId);
  return { ...scanArgs(target, flags), checkId };
}

const CHECK_IDS = `The check ids are: ${CHECK_DEFINITIONS.map((check) => check.id).join(', ')}`;

function assertCheckId(checkId: string): void {
  if (CHECK_DEFINITIONS.some((check) => check.id === checkId)) return;
  throw new InvalidArgumentError(`no check has the id "${checkId}". ${CHECK_IDS}`);
}

function assertOnly(
  flags: ReadonlyMap<string, string | true>,
  allowed: readonly string[],
  command: string,
): void {
  for (const name of flags.keys()) {
    if (allowed.includes(name)) continue;
    throw new InvalidArgumentError(`--${name} does not apply to honeyguide ${command}`);
  }
}

interface Arguments {
  readonly flags: Map<string, string | true>;
  readonly positional: string[];
}

function readArguments(argv: readonly string[]): Arguments {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];

  for (const argument of argv) {
    if (!argument.startsWith('--')) {
      positional.push(argument);
      continue;
    }
    const [name = '', ...rest] = argument.slice(2).split('=');
    const value = rest.length === 0 ? true : rest.join('=');
    assertKnownFlag(name, value);
    flags.set(name, value);
  }
  return { flags, positional };
}

function scanArgs(target: string, flags: ReadonlyMap<string, string | true>): ParsedArgs {
  const baseline = flags.get('baseline');
  const format = readFormat(flags);
  return {
    target,
    format,
    json: format === 'json',
    noBadge: flags.has('no-badge'),
    dom: flags.has('dom'),
    styleSheets: !flags.has('no-style-sheets'),
    probe: flags.has('probe'),
    probeAllowCrossOrigin: flags.has('probe-cross-origin'),
    probeCallUnknownTool: flags.has('probe-error-contract'),
    uaProbes: !flags.has('no-ua-probes'),
    allowPrivateAddresses: flags.has('allow-private-addresses'),
    timeoutMs: readMilliseconds(flags.get('timeout'), 'timeout'),
    deadlineMs: readMilliseconds(flags.get('deadline'), 'deadline'),
    gate: parseGate(flags.get('fail-on')),
    baseline: baseline === true ? undefined : baseline,
    jsonFile: readOutputFile(flags.get('json-file'), 'json-file'),
    sarifFile: readOutputFile(flags.get('sarif-file'), 'sarif-file'),
  };
}

function assertKnownFlag(name: string, value: string | true): void {
  if ((BOOLEAN_FLAGS as readonly string[]).includes(name)) {
    if (value !== true) {
      throw new InvalidArgumentError(`--${name} does not take a value`);
    }
    return;
  }
  if ((VALUE_FLAGS as readonly string[]).includes(name)) {
    if (value === true || value === '') {
      throw new InvalidArgumentError(`--${name} needs a value, for example --${name}=…`);
    }
    return;
  }
  if (name === 'help') return;
  throw new InvalidArgumentError(`unknown option --${name}.\n\n${USAGE}`);
}

function readFormat(flags: ReadonlyMap<string, string | true>): Format {
  const value = flags.get('format');
  const given = FORMAT_FLAGS.filter((flag) => flags.has(flag));
  if (given.length > 1) {
    throw new InvalidArgumentError(`--${given.join(' and --')} name two formats. Use one`);
  }
  const [named] = given;
  if (value === undefined) return named ?? 'text';
  const format = FORMATS.find((candidate) => candidate === value);
  if (format === undefined) {
    throw new InvalidArgumentError(
      `unknown --format value "${String(value)}". Use one of: ${FORMATS.join(', ')}`,
    );
  }
  if (named !== undefined && format !== named) {
    throw new InvalidArgumentError(`--${named} and --format=${format} name two formats. Use one`);
  }
  return format;
}

/** A report file must go to a directory that exists: a typo must not cost a scan. */
function readOutputFile(value: string | true | undefined, name: string): string | undefined {
  if (value === undefined || value === true) return undefined;
  if (!existsSync(dirname(resolve(value)))) {
    throw new InvalidArgumentError(`--${name}: the directory of ${value} does not exist`);
  }
  return value;
}

function readMilliseconds(value: string | true | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(`--${name} must be a positive number of milliseconds`);
  }
  return Math.round(parsed);
}

/** `--fail-on` accepts a tier name or a minimum score. Default: the worst tier. */
export function parseGate(value: string | true | undefined): Gate {
  if (value === undefined || value === true) return { kind: 'tier', tier: 'not-ready' };

  const asNumber = Number(value);
  if (value.trim() !== '' && Number.isFinite(asNumber)) {
    if (asNumber < 0 || asNumber > 100) {
      throw new InvalidArgumentError(
        `--fail-on=${value} is out of range: a score threshold is between 0 and 100`,
      );
    }
    return { kind: 'score', minimum: asNumber };
  }

  if (value === 'agent-ready') {
    throw new InvalidArgumentError(
      '--fail-on=agent-ready would fail every scan, since every result is agent-ready or worse. ' +
        'Use a numeric threshold such as --fail-on=85.',
    );
  }
  if (tierRank(value) === -1) {
    throw new InvalidArgumentError(
      `unknown --fail-on value "${value}". Use a minimum score, or a tier: ${GATEABLE_TIERS}`,
    );
  }
  return { kind: 'tier', tier: value as Tier };
}

/** Does this report fail the build? A tier gate compares the final tier, a score gate the score. */
export function gateFails(report: Pick<ReadinessReport, 'score' | 'tier'>, gate: Gate): boolean {
  if (gate.kind === 'score') return report.score < gate.minimum;
  return tierRank(report.tier) <= tierRank(gate.tier);
}

export function describeGate(gate: Gate): string {
  return gate.kind === 'score' ? `score below ${gate.minimum}` : `tier ${gate.tier} or worse`;
}
