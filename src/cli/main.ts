/**
 * The `honeyguide` command.
 *
 * `main` returns an exit code rather than calling `process.exit`, so the whole
 * command is testable in-process: the bin shim is a few lines and everything
 * interesting happens here.
 */

import { ScanBudget } from '../net/budget.js';
import { HttpClient } from '../net/http-client.js';
import type { FetchLike } from '../net/http-client.js';
import { createPinnedFetch } from '../net/pinned-fetch.js';
import type { PinnedFetch } from '../net/pinned-fetch.js';
import { UrlPolicy } from '../net/url-policy.js';
import { capNestingDepth } from '../html/document.js';
import {
  AbortedError,
  TargetBlockedError,
  TargetUnreachableError,
  UrlRefusedError,
  errorMessage,
  isHoneyguideError,
} from '../errors.js';
import type { HoneyguideError, HoneyguideErrorCode } from '../errors.js';
import { checkReadiness, verifyCheck } from '../readiness/index.js';
import type { ReadinessOptions } from '../readiness/index.js';
import type {
  CheckCategory,
  CheckStatus,
  Impact,
  ReadinessCheck,
  ReadinessReport,
  ScanProgress,
} from '../readiness/types.js';
import { BOLD, CYAN, DIM, GREEN, RED, RESET, YELLOW } from './ansi.js';
import {
  EXIT,
  USAGE,
  describeGate,
  gateFails,
  parseArgs,
  parseExplainArgs,
  parseVerifyArgs,
} from './args.js';
import type { Format, ParsedArgs } from './args.js';
import { explainDocument, explainLines, verificationExit, verificationLines } from './commands.js';
import { compareWithBaseline, readBaseline } from './baseline.js';
import type { BaselineChange } from './baseline.js';
import { scanInChild } from './dom-scan.js';
import type { DomChildOverrides, DomStop } from './dom-scan.js';
import {
  MAX_STYLE_SHEETS,
  MAX_STYLE_SHEET_REQUESTS,
  MAX_STYLE_SHEET_TOTAL_BYTES,
  requestSheet,
} from './style-sheets.js';
import { renderMarkdown } from './markdown.js';
import { printable, printableCopy, toJson } from './terminal.js';

const CATEGORY_LABELS: Readonly<Record<CheckCategory, string>> = {
  discovery: 'Discovery',
  content: 'Content',
  security: 'Security & trust',
  'machine-content': 'Machine-readable content',
  protocols: 'Agent protocols & API',
  commerce: 'Commerce & payments',
};

const IMPACT_RANK: Readonly<Record<Impact, number>> = { high: 0, medium: 1, low: 2 };
const IMPACT_COLOUR: Readonly<Record<Impact, string>> = { high: RED, medium: YELLOW, low: DIM };

const MAX_LISTED_FIXES = 5;
const DOM_HTML_CAP = 2 * 1024 * 1024;
/** The home page and its redirect hops. */
const DOM_PAGE_REQUESTS = 4;

// The library's own defaults, restated so the banner, the audit and `--dom`
// cannot disagree about what the user was promised.
const DEFAULT_DEADLINE_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 12_000;

/** The request estimate that README.md and docs/readiness.md also state. */
export const ESTIMATED_REQUESTS = 45;

/** Below this there is no point starting a request, so `--dom` is skipped. */
const MIN_DOM_DEADLINE_MS = 500;

export interface OutputStream {
  log(message: string): void;
  error(message: string): void;
}

/** Where the progress line goes. `write` adds no line end. */
export interface ProgressWriter {
  write(text: string): void;
}

export interface MainDependencies {
  readonly output?: OutputStream;
  /**
   * The terminal for the progress line, or `null` for no progress line. The
   * default is stderr when stderr is a terminal. A log file gets no line,
   * because each step would add a line to it.
   */
  readonly progress?: ProgressWriter | null;
  readonly colour?: boolean;
  /**
   * A transport to use instead of the default.
   *
   * The default pins DNS answers and deliberately ignores `globalThis.fetch`,
   * so a test or an embedder that wants a stub has to hand it in here.
   */
  readonly fetch?: FetchLike;
  /** Stops the scan. The bin shim aborts it on SIGINT. */
  readonly signal?: AbortSignal;
  readonly domChild?: DomChildOverrides;
}

export async function main(
  argv: readonly string[],
  dependencies: MainDependencies = {},
): Promise<number> {
  const output = dependencies.output ?? console;
  const colour = dependencies.colour ?? process.stdout.isTTY;
  const paint = (code: string, text: string): string => (colour ? `${code}${text}${RESET}` : text);

  if (argv.includes('--help') || argv.length === 0) {
    output.error(USAGE);
    return argv.includes('--help') ? EXIT.ok : EXIT.usage;
  }

  const command = COMMANDS.get(argv[0] ?? '');
  if (command !== undefined) return runCommand(command, argv, { output, paint }, dependencies);

  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    printArgumentError(error, output);
    // The arguments did not parse, so the token is the only sign that the
    // caller reads stdout as JSON.
    if (argv.some((argument) => JSON_ARGUMENTS.has(argument))) output.log(errorDocument(error));
    return EXIT.usage;
  }

  try {
    return await runScan(args, { output, paint }, dependencies);
  } catch (error) {
    return scanFailure(error, output, args.json);
  }
}

const JSON_ARGUMENTS: ReadonlySet<string> = new Set(['--json', '--format=json']);

type Command = (
  argv: readonly string[],
  renderer: Renderer,
  dependencies: MainDependencies,
) => number | Promise<number>;

/** The first argument that starts a command. Each other first argument is a site to scan. */
const COMMANDS: ReadonlyMap<string, Command> = new Map<string, Command>([
  ['explain', explain],
  ['verify', verify],
]);

async function runCommand(
  command: Command,
  argv: readonly string[],
  renderer: Renderer,
  dependencies: MainDependencies,
): Promise<number> {
  try {
    return await command(argv.slice(1), renderer, dependencies);
  } catch (error) {
    return scanFailure(error, renderer.output, argv.includes('--json'));
  }
}

function explain(argv: readonly string[], { output, paint }: Renderer): number {
  const args = parseExplainArgs(argv);
  if (args.json) output.log(toJson(explainDocument(args.checkId)));
  else for (const line of explainLines(args.checkId, paint)) output.log(line);
  return EXIT.ok;
}

async function verify(
  argv: readonly string[],
  { output, paint }: Renderer,
  dependencies: MainDependencies,
): Promise<number> {
  const args = parseVerifyArgs(argv);
  if (!args.json) {
    const cost = `1 request, or about ${ESTIMATED_REQUESTS} more when the check needs other files of the site`;
    output.error(paint(DIM, `  running ${args.checkId} on ${printable(args.target)}: ${cost}`));
  }
  const line = progressLine(dependencies);
  const result = await verifyCheck(args.target, args.checkId, {
    ...scanOptionsFrom(args, dependencies),
    onProgress: (progress) => {
      line.show(progressText(progress));
    },
  }).finally(line.erase);

  if (args.json) output.log(toJson(result));
  else for (const text of verificationLines(printableCopy(result), paint)) output.log(text);
  return verificationExit(result.check);
}

/**
 * The message of an unknown option ends with the usage text. That text is the
 * CLI's own, so it keeps its lines. The part before it has text of the user.
 */
function printArgumentError(error: unknown, output: OutputStream): void {
  const message = errorMessage(error);
  const usage = message.endsWith(USAGE) ? USAGE : '';
  const text = message.slice(0, message.length - usage.length).trimEnd();
  output.error(`honeyguide: ${printable(text)}`);
  if (usage === '') return;
  for (const line of ['', ...usage.split('\n')]) output.error(line);
}

/** The text of a failed scan for a person on stderr, the document for `--json` on stdout. */
function scanFailure(error: unknown, output: OutputStream, json: boolean): number {
  const code = isHoneyguideError(error) ? ` [${error.code}]` : '';
  output.error(`honeyguide: ${printable(errorMessage(error))}${code}`);
  if (json) output.log(errorDocument(error));
  return isHoneyguideError(error) ? EXIT_BY_ERROR[error.code] : EXIT.incomplete;
}

/**
 * The `--json` document of a run that gives no report. Its only key is
 * `error`, which a report never has, so no reader takes it for a report.
 */
function errorDocument(error: unknown): string {
  const fields = isHoneyguideError(error)
    ? { code: error.code, message: errorMessage(error), ...classFields(error) }
    : { code: 'INTERNAL_ERROR', message: errorMessage(error) };
  return toJson({ error: fields });
}

function classFields(error: HoneyguideError): Readonly<Record<string, unknown>> {
  if (error instanceof TargetBlockedError) {
    return { access: error.access, status: error.status, vendor: error.vendor };
  }
  if (error instanceof TargetUnreachableError) {
    return { access: error.details['access'], kind: error.details['kind'] };
  }
  if (error instanceof UrlRefusedError) return { reason: error.reason };
  return {};
}

/** A record over each code, so a new error code without an exit code is a compile error. */
const EXIT_BY_ERROR: Readonly<Record<HoneyguideErrorCode, number>> = {
  INVALID_ARGUMENT: EXIT.usage,
  URL_REFUSED: EXIT.usage,
  TARGET_UNREACHABLE: EXIT.unreachable,
  TARGET_BLOCKED: EXIT.blocked,
  RESPONSE_TOO_LARGE: EXIT.incomplete,
  BUDGET_EXCEEDED: EXIT.incomplete,
  DEADLINE_EXCEEDED: EXIT.incomplete,
  ABORTED: EXIT.interrupted,
  UNSUPPORTED_ENVIRONMENT: EXIT.incomplete,
};

function scanOptionsFrom(args: ParsedArgs, dependencies: MainDependencies): ReadinessOptions {
  const { fetch: transport, signal } = dependencies;
  return {
    ...(transport === undefined ? {} : { fetch: transport as typeof fetch }),
    ...(signal === undefined ? {} : { signal }),
    probe: args.probe,
    probeAllowCrossOrigin: args.probeAllowCrossOrigin,
    probeCallUnknownTool: args.probeCallUnknownTool,
    uaProbes: args.uaProbes,
    allowPrivateAddresses: args.allowPrivateAddresses,
    ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
    ...(args.deadlineMs === undefined ? {} : { deadlineMs: args.deadlineMs }),
  };
}

/** What the scan will send, said before the first request. */
function banner(args: ParsedArgs): string {
  const seconds = Math.round((args.deadlineMs ?? DEFAULT_DEADLINE_MS) / 1000);
  const sheets = args.styleSheets ? ` and at most ${MAX_STYLE_SHEETS} style sheets` : '';
  const dom = args.dom ? `, plus the home page${sheets} for --dom` : '';
  return `  scanning ${printable(args.target)}: about ${ESTIMATED_REQUESTS} polite requests plus redirect hops${dom}, at most ${seconds}s`;
}

async function runScan(
  args: ParsedArgs,
  renderer: Renderer,
  dependencies: MainDependencies,
): Promise<number> {
  const { output, paint } = renderer;
  // Before the first request: a file that does not compare must not cost a scan.
  const baseline = args.baseline === undefined ? null : await readBaseline(args.baseline);
  if (!args.json) output.error(paint(DIM, banner(args)));

  const { report, dom } = await scanWithProgress(args, dependencies, output);
  // The DOM phase reports each failure in its summary, so an abort needs this.
  if (dependencies.signal?.aborted === true) throw new AbortedError();
  const change = baseline === null ? null : compareWithBaseline(report, baseline);
  const failures = gateFailures(report, args, change);

  printReport(args.format, report, { dom, change }, renderer);
  if (!args.json) {
    for (const failure of failures) output.error(paint(RED, `  gate failed: ${failure}`));
  }
  return exitCodeOf(failures.length > 0, dom);
}

function printReport(
  format: Format,
  report: ReadinessReport,
  extras: ReportExtras,
  renderer: Renderer,
): void {
  const { dom, change } = extras;
  if (format === 'json') {
    renderer.output.log(toJson({ ...report, dom, baseline: change }));
  } else if (format === 'markdown') {
    renderer.output.log(renderMarkdown(report, extras));
  } else {
    renderReport(printableCopy(report), { dom: printableCopy(dom), change }, renderer);
  }
}

/** Carriage return, then the escape sequence that erases the line. */
const ERASE_LINE = '\r\u001b[2K';

const PHASE_TEXT: Readonly<Record<Exclude<ScanProgress['phase'], 'check'>, string>> = {
  homepage: 'reading the homepage',
  site: 'reading the files of the site',
  probe: 'opening the MCP session',
};

function progressText(progress: ScanProgress): string {
  if (progress.phase !== 'check') return PHASE_TEXT[progress.phase];
  return `check ${progress.index}/${progress.total}: ${progress.name}`;
}

interface ProgressLine {
  readonly show: (text: string) => void;
  readonly erase: () => void;
}

/** The line of the terminal that shows the current step. Without a terminal, it does nothing. */
function progressLine(dependencies: MainDependencies): ProgressLine {
  const terminal =
    dependencies.progress === undefined
      ? process.stderr.isTTY
        ? process.stderr
        : null
      : dependencies.progress;
  return {
    show: (text) => {
      terminal?.write(`${ERASE_LINE}  ${text}`);
    },
    erase: () => {
      terminal?.write(ERASE_LINE);
    },
  };
}

/** The audit and the DOM phase, with the current step on one line of the terminal. */
async function scanWithProgress(
  args: ParsedArgs,
  dependencies: MainDependencies,
  output: OutputStream,
): Promise<{ report: ReadinessReport; dom: DomSummary | null }> {
  const { show, erase } = progressLine(dependencies);
  try {
    const report = await checkReadiness(args.target, {
      ...scanOptionsFrom(args, dependencies),
      onProgress: (progress) => {
        show(progressText(progress));
      },
    });
    if (!args.dom) return { report, dom: null };
    show('running the DOM rules');
    // jsdom can print during this phase. Its text must not start on the progress line.
    const below = {
      error: (message: string): void => {
        erase();
        output.error(message);
      },
    };
    return { report, dom: await domPhase(args, report, dependencies, below) };
  } finally {
    erase();
  }
}

/** Each reason for exit code 1: the `--fail-on` gate, and a score below the baseline score. */
function gateFailures(
  report: ReadinessReport,
  args: ParsedArgs,
  change: BaselineChange | null,
): string[] {
  const failures: string[] = [];
  if (gateFails(report, args.gate)) {
    failures.push(`${describeGate(args.gate)} (got ${report.score}, ${report.tier})`);
  }
  if (change !== null && report.score < change.score) {
    failures.push(`the score ${report.score} is lower than the baseline score ${change.score}`);
  }
  return failures;
}

/**
 * A limit that stops the DOM phase leaves the run unfinished. That comes
 * before the gate, because the gate result is then not the whole answer.
 */
function exitCodeOf(gateFailed: boolean, dom: DomSummary | null): number {
  if (dom?.stopped !== undefined) return EXIT.incomplete;
  return gateFailed ? EXIT.gateFailed : EXIT.ok;
}

interface Renderer {
  readonly output: OutputStream;
  readonly paint: (code: string, text: string) => string;
}

interface DomSummary {
  readonly error?: string;
  /** With `error`, when a limit or the caller stopped the DOM phase. */
  readonly stopped?: DomStop;
  readonly violations?: readonly { id: string; agentImpact: string | null; nodes: number }[];
  readonly incomplete?: readonly { id: string; nodes: number }[];
  /** The external style sheets that jsdom applied for the findings. */
  readonly readStyleSheets?: number;
  /**
   * The external style sheets that a browser applies and this scan did not
   * read. The scan cannot see what they hide or which cursor they give.
   */
  readonly unreadStyleSheets?: number;
  /** The requests of the DOM phase: the home page, the sheets, and each redirect hop. */
  readonly requests?: number;
  /** Each host that got a request of the DOM phase. */
  readonly hosts?: readonly string[];
}

interface ReportExtras {
  readonly dom: DomSummary | null;
  readonly change: BaselineChange | null;
}

function renderReport(report: ReadinessReport, extras: ReportExtras, renderer: Renderer): void {
  const { output, paint } = renderer;
  const { dom, change } = extras;
  const statusIcon: Readonly<Record<CheckStatus, string>> = {
    pass: paint(GREEN, '✓'),
    partial: paint(YELLOW, '~'),
    fail: paint(RED, '✗'),
    na: paint(DIM, '·'),
  };

  const tierColour =
    report.tier === 'agent-ready' ? GREEN : report.tier === 'operable' ? YELLOW : RED;
  output.log('');
  output.log(`  ${paint(BOLD, report.site)}`);
  if (report.finalUrl !== new URL(report.site).href) {
    output.log(`  ${paint(DIM, `redirected to ${report.finalUrl}`)}`);
  }
  output.log(`  ${paint(tierColour + BOLD, `${report.score} / 100 · ${report.label}`)}`);
  if (report.tierNote !== undefined) output.log(`  ${paint(DIM, report.tierNote)}`);

  const coverage = report.coverage;
  const unmeasured = coverage.unmeasured === 0 ? '' : `, ${coverage.unmeasured} not measured`;
  const seconds = Math.round(coverage.elapsedMs / 100) / 10;
  const summary = [
    `${coverage.checks} checks`,
    `${coverage.pagesSampled} page(s) sampled`,
    `${coverage.requestsMade} requests in ${seconds}s${unmeasured}`,
  ].join(' · ');
  output.log(`  ${paint(DIM, summary)}`);
  output.log('');

  renderBuckets(report, renderer);
  renderCategories(report, statusIcon, renderer);
  if (report.mcp !== undefined) renderMcp(report, statusIcon, renderer);
  renderProfiles(report, renderer);
  renderFixes(report, renderer);
  if (dom !== null) renderDom(dom, renderer);
  if (change !== null) renderChange(report, change, renderer);
  renderWarnings(report, renderer);
  output.log('');
}

function renderBuckets(report: ReadinessReport, { output, paint }: Renderer): void {
  const buckets = report.buckets;
  const earned = (value: number, available: number): string => {
    const ratio = available === 0 ? 0 : value / available;
    const colour = ratio >= 0.7 ? GREEN : ratio >= 0.4 ? YELLOW : RED;
    return paint(colour, `${value} / ${available}`.padEnd(11));
  };
  const notApplicable = buckets.extended.notApplicable ?? 0;
  const naNote = notApplicable === 0 ? '' : `, ${notApplicable} n/a`;

  const core = `${buckets.core.passing}/${buckets.core.total} checks passed`;
  output.log(
    `  Core         ${earned(buckets.core.earned, buckets.core.available)}  ${paint(DIM, core)}`,
  );
  const extended = `${buckets.extended.passing}/${buckets.extended.total} applicable passed${naNote}`;
  output.log(
    `  Extended     ${earned(buckets.extended.earned, buckets.extended.available)}  ${paint(DIM, extended)}`,
  );
  const signals = buckets.emerging.signals.map((signal) => signal.id).join(', ');
  output.log(
    `  Emerging     ${paint(CYAN, `+${buckets.emerging.points}`)}       ${paint(DIM, signals === '' ? 'none detected' : signals)}`,
  );
  output.log('');
}

function renderCategories(
  report: ReadinessReport,
  statusIcon: Readonly<Record<CheckStatus, string>>,
  { output, paint }: Renderer,
): void {
  for (const [category, label] of Object.entries(CATEGORY_LABELS)) {
    const checks = report.checks.filter((check) => check.category === category);
    if (checks.length === 0) continue;
    output.log(`  ${paint(BOLD, label)}`);
    for (const check of checks) {
      output.log(`    ${statusIcon[check.status]} ${check.name}  ${paint(DIM, check.evidence)}`);
    }
  }
}

function renderMcp(
  report: ReadinessReport,
  statusIcon: Readonly<Record<CheckStatus, string>>,
  { output, paint }: Renderer,
): void {
  const mcp = report.mcp;
  if (mcp === undefined) return;
  output.log('');
  output.log(`  ${paint(BOLD, 'MCP server quality (live probe)')}`);

  if (mcp.authRequired === true) {
    output.log(`    ${paint(GREEN, '✓')} ${mcp.endpoint ?? ''}  ${paint(DIM, mcp.evidence ?? '')}`);
    return;
  }
  if (mcp.reachable === false) {
    output.log(`    ${paint(DIM, mcp.evidence ?? '')}`);
    return;
  }
  const name = mcp.serverInfo?.name === undefined ? '' : ` (${mcp.serverInfo.name})`;
  const header = `${mcp.endpoint ?? ''}${name}. ${mcp.passing}/${mcp.total} quality checks passed`;
  output.log(`    ${paint(DIM, header)}`);
  for (const check of mcp.checks) {
    output.log(`    ${statusIcon[check.status]} ${check.name}  ${paint(DIM, check.evidence)}`);
  }
}

function renderProfiles(report: ReadinessReport, { output, paint }: Renderer): void {
  const scored = Object.entries(report.profiles).filter(([, profile]) => profile.score !== null);
  if (scored.length === 0) return;
  output.log('');
  output.log(`  ${paint(BOLD, 'Readiness by audience')}`);
  for (const [name, profile] of scored) {
    const score = profile.score ?? 0;
    const colour = score >= 70 ? GREEN : score >= 40 ? YELLOW : RED;
    const noun = profile.applicable === 1 ? 'check' : 'checks';
    output.log(
      `    ${paint(colour, String(score).padStart(3))}  ${name.replace(/_/g, ' ')}  ${paint(DIM, `(${profile.applicable} ${noun})`)}`,
    );
  }
}

function renderFixes(report: ReadinessReport, { output, paint }: Renderer): void {
  // Ordered by impact, which is the scoring weight restated, so this is also
  // the order that moves the score most.
  const fixes = report.checks
    .filter(
      (check): check is ReadinessCheck & { remediation: string } =>
        (check.status === 'fail' || check.status === 'partial') && check.remediation !== undefined,
    )
    .sort(
      (left, right) =>
        IMPACT_RANK[left.impact] - IMPACT_RANK[right.impact] || right.weight - left.weight,
    );
  if (fixes.length === 0) return;

  output.log('');
  output.log(`  ${paint(BOLD, 'Start with these')}`);
  fixes.slice(0, MAX_LISTED_FIXES).forEach((check, index) => {
    const heading = check.problem ?? check.name;
    output.log(
      `    ${paint(BOLD, String(index + 1))}. ${paint(BOLD, heading)}  ${paint(IMPACT_COLOUR[check.impact], `[${check.impact}]`)}`,
    );
    output.log(`       ${check.remediation}`);
    const firstStep = check.guidance?.steps[0];
    if (firstStep !== undefined) output.log(`       ${paint(DIM, `First step: ${firstStep}`)}`);
  });
  if (fixes.length > MAX_LISTED_FIXES) {
    const remaining = fixes.length - MAX_LISTED_FIXES;
    output.log(
      `    ${paint(DIM, `and ${remaining} more (--json for all, with fix steps and examples)`)}`,
    );
  }
}

function renderDom(dom: DomSummary, { output, paint }: Renderer): void {
  output.log('');
  output.log(`  ${paint(BOLD, 'DOM rules (raw homepage HTML)')}`);
  if (dom.error !== undefined) {
    output.log(`    ${paint(DIM, dom.error)}`);
    return;
  }
  const violations = dom.violations ?? [];
  const incomplete = dom.incomplete ?? [];
  if (violations.length === 0 && incomplete.length === 0) {
    output.log(`    ${paint(GREEN, '✓')} no violations in server HTML`);
  }
  for (const finding of violations) {
    const detail = `${finding.nodes} node(s), agent impact: ${finding.agentImpact ?? 'unknown'}`;
    output.log(`    ${paint(RED, '✗')} ${finding.id}  ${paint(DIM, detail)}`);
  }
  for (const finding of incomplete) {
    output.log(
      `    ${paint(YELLOW, '~')} ${finding.id}  ${paint(DIM, `${finding.nodes} node(s) need review`)}`,
    );
  }
  renderStyleSheets(dom, { output, paint });
  output.log(
    `    ${paint(DIM, 'Static HTML only: run the browser example for the hydrated DOM.')}`,
  );
}

function renderStyleSheets(dom: DomSummary, { output, paint }: Renderer): void {
  const plural = (count: number, noun: string): string =>
    `${count} ${noun}${count === 1 ? '' : 's'}`;
  const read = plural(dom.readStyleSheets ?? 0, 'external style sheet');
  const sent = `${plural(dom.requests ?? 0, 'request')} to ${(dom.hosts ?? []).join(', ')}`;
  output.log(`    ${paint(DIM, `${read} read. ${sent}.`)}`);

  const unread = dom.unreadStyleSheets ?? 0;
  if (unread === 0) return;
  const sheets = plural(unread, 'external style sheet');
  output.log(`    ${paint(YELLOW, '!')} Not measured without a browser: the effect of ${sheets}.`);
  output.log(
    `      ${paint(DIM, 'They can hide an element that has a finding here, and they can give a pointer cursor.')}`,
  );
}

function renderChange(
  report: ReadinessReport,
  change: BaselineChange,
  { output, paint }: Renderer,
): void {
  const sign = change.scoreChange > 0 ? '+' : '';
  const difference = change.scoreChange === 0 ? 'no change' : `${sign}${change.scoreChange}`;
  output.log('');
  output.log(`  ${paint(BOLD, 'Change from the baseline')}`);
  output.log(`    score ${report.score}, was ${change.score} (${difference})`);
  for (const check of change.checks) {
    output.log(`    ${check.id}  ${paint(DIM, `${check.from} → ${check.to}`)}`);
  }
}

function renderWarnings(report: ReadinessReport, { output, paint }: Renderer): void {
  if (report.warnings.length === 0) return;
  output.log('');
  output.log(`  ${paint(BOLD, 'Scan notes')}`);
  for (const warning of report.warnings) output.log(`    ${paint(DIM, warning)}`);
}

/**
 * Run the DOM phase inside what is LEFT of the deadline.
 *
 * The banner promises one wall clock for the whole command. Giving this phase
 * a fresh budget of the same size made the worst case twice what was printed,
 * so a spent deadline skips it and says so rather than quietly doubling.
 */
async function domPhase(
  args: ParsedArgs,
  report: ReadinessReport,
  dependencies: MainDependencies,
  output: Pick<OutputStream, 'error'>,
): Promise<DomSummary> {
  const total = args.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const remaining = total - report.coverage.elapsedMs;
  if (remaining < MIN_DOM_DEADLINE_MS) {
    return {
      error: `DOM scan skipped: the audit used the whole ${total}ms deadline`,
      stopped: 'deadline',
    };
  }
  // The same pinned transport the audit used, unless one was injected: `--dom`
  // is not a side door around address pinning any more than around the budget.
  const policy = new UrlPolicy({ allowPrivateAddresses: args.allowPrivateAddresses });
  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const chosen = await transportFor(dependencies.fetch, policy, timeoutMs);
  const stop = AbortSignal.any([
    AbortSignal.timeout(remaining),
    ...(dependencies.signal === undefined ? [] : [dependencies.signal]),
  ]);
  try {
    const summary = await runDomScan({
      site: report.finalUrl,
      policy,
      fetchImpl: chosen.fetch,
      deadlineMs: remaining,
      totalDeadlineMs: total,
      timeoutMs,
      styleSheets: args.styleSheets,
      stop,
      child: dependencies.domChild ?? {},
      // jsdom prints text of the page, so each line passes the same filter as the report.
      stderr: (text) => {
        for (const line of text.split('\n')) output.error(printable(line));
      },
    });
    // A request of this phase can meet the deadline before the child process
    // does. The exit code must not depend on which of the two met it first.
    const atDeadline = stop.aborted && dependencies.signal?.aborted !== true;
    return summary.error !== undefined && atDeadline
      ? { ...summary, stopped: 'deadline' }
      : summary;
  } finally {
    await chosen.close();
  }
}

/** An injected transport as given, or the pinned default, behind one shape. */
async function transportFor(
  transport: FetchLike | undefined,
  policy: UrlPolicy,
  connectTimeoutMs: number,
): Promise<PinnedFetch> {
  if (transport !== undefined) return { fetch: transport, close: () => Promise.resolve() };
  return createPinnedFetch({ policy, connectTimeoutMs });
}

/**
 * Fetch the homepage and its style sheets, and run the DOM rules over them.
 *
 * Each fetch goes through the same URL policy, byte cap, deadline and
 * per-request timeout as the readiness audit, so `--dom` is not a side door
 * around any of them. It had its own hardcoded 30-second budget and never saw
 * `--deadline` or `--timeout`, so `--deadline=2000` was honoured for the audit
 * and ignored for the phase that then took ten seconds.
 */
interface RunDomScanOptions {
  readonly site: string;
  readonly policy: UrlPolicy;
  readonly fetchImpl: FetchLike;
  /** The same wall-clock limit the banner promised, not a second hidden one. */
  readonly deadlineMs: number;
  /** The `--deadline` value of the whole command. */
  readonly totalDeadlineMs: number;
  readonly timeoutMs: number;
  /** False for `--no-style-sheets`: the scan then sends one request, for the home page. */
  readonly styleSheets: boolean;
  /** Stops the requests and the child process: the deadline, or the signal of the caller. */
  readonly stop: AbortSignal;
  readonly child: DomChildOverrides;
  /** Prints what jsdom wrote to stderr. */
  readonly stderr: (text: string) => void;
}

async function runDomScan(options: RunDomScanOptions): Promise<DomSummary> {
  try {
    const budget = new ScanBudget({
      deadlineMs: options.deadlineMs,
      maxTotalBytes: DOM_HTML_CAP + MAX_STYLE_SHEET_TOTAL_BYTES,
      maxRequests: DOM_PAGE_REQUESTS + MAX_STYLE_SHEET_REQUESTS,
      signal: options.stop,
    });
    // A sheet can be on a host that the user did not name, so the report
    // lists each host that a request of this phase reached.
    const hosts = new Set<string>();
    const client = new HttpClient({
      fetchImpl: async (url, init) => {
        hosts.add(new URL(url).host);
        return options.fetchImpl(url, init);
      },
      policy: options.policy,
      budget,
      userAgent: 'Honeyguide-DOM/1.0',
      defaultMaxBytes: DOM_HTML_CAP,
      requestTimeoutMs: options.timeoutMs,
    });
    const result = await scanInChild({
      overrides: options.child,
      stop: options.stop,
      deadlineMs: options.totalDeadlineMs,
      stderr: options.stderr,
      page: async () => {
        const response = await client.get(options.site, { headers: { accept: 'text/html' } });
        if (!response.ok) {
          const reason = response.failure?.message ?? `HTTP ${response.status}`;
          return { error: `DOM scan skipped: ${reason}` };
        }
        // jsdom has no depth limit. A browser stops at `MAX_TREE_DEPTH`, and the
        // rules read the ancestors of each node, so a deeper tree costs seconds.
        return {
          html: capNestingDepth(response.body),
          url: response.url,
          styleSheets: options.styleSheets,
        };
      },
      sheet: async (url, origins) => requestSheet(client, url, origins),
    });
    if ('error' in result) return result;
    return { ...result, requests: budget.snapshot().requestsMade, hosts: [...hosts] };
  } catch (error) {
    return { error: `DOM scan failed: ${errorMessage(error)}` };
  }
}
