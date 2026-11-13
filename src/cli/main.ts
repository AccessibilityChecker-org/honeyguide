/**
 * The `honeyguide` command.
 *
 * `main` returns an exit code rather than calling `process.exit`, so the whole
 * command is testable in-process: the bin shim is a few lines and everything
 * interesting happens here.
 */

import type { JSDOM as JsdomConstructor } from 'jsdom';

import { ScanBudget } from '../net/budget.js';
import { HttpClient } from '../net/http-client.js';
import type { FetchLike } from '../net/http-client.js';
import { createPinnedFetch } from '../net/pinned-fetch.js';
import type { PinnedFetch } from '../net/pinned-fetch.js';
import { UrlPolicy } from '../net/url-policy.js';
import { JSDOM_WITH_CASCADE, jsdomMajor } from '../dom-utils.js';
import { errorMessage, isHoneyguideError } from '../errors.js';
import { checkReadiness } from '../readiness/index.js';
import type { ReadinessOptions } from '../readiness/index.js';
import type {
  CheckCategory,
  CheckStatus,
  Impact,
  ReadinessCheck,
  ReadinessReport,
} from '../readiness/types.js';
import { USAGE, describeGate, gateFails, parseArgs } from './args.js';
import type { ParsedArgs } from './args.js';
import {
  MAX_STYLE_SHEETS,
  MAX_STYLE_SHEET_REQUESTS,
  MAX_STYLE_SHEET_TOTAL_BYTES,
  countStyleSheets,
  loadStyleSheets,
} from './style-sheets.js';

const EXIT_OK = 0;
const EXIT_GATE_FAILED = 1;
const EXIT_ERROR = 2;

const BOLD = '\u001b[1m';
const DIM = '\u001b[2m';
const RESET = '\u001b[0m';
const GREEN = '\u001b[32m';
const YELLOW = '\u001b[33m';
const RED = '\u001b[31m';
const CYAN = '\u001b[36m';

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

/** Below this there is no point starting a request, so `--dom` is skipped. */
const MIN_DOM_DEADLINE_MS = 500;

interface OutputStream {
  log(message: string): void;
  error(message: string): void;
}

export interface MainDependencies {
  readonly output?: OutputStream;
  readonly colour?: boolean;
  /**
   * A transport to use instead of the default.
   *
   * The default pins DNS answers and deliberately ignores `globalThis.fetch`,
   * so a test or an embedder that wants a stub has to hand it in here.
   */
  readonly fetch?: FetchLike;
  /** A jsdom to use for `--dom` instead of the installed one. */
  readonly jsdom?: () => Promise<{ readonly JSDOM: typeof JsdomConstructor }>;
}

type JsdomLoader = NonNullable<MainDependencies['jsdom']>;

export async function main(
  argv: readonly string[],
  dependencies: MainDependencies = {},
): Promise<number> {
  const output = dependencies.output ?? console;
  const colour = dependencies.colour ?? process.stdout.isTTY;
  const paint = (code: string, text: string): string => (colour ? `${code}${text}${RESET}` : text);

  if (argv.includes('--help') || argv.length === 0) {
    output.error(USAGE);
    return argv.includes('--help') ? EXIT_OK : EXIT_ERROR;
  }

  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    output.error(`honeyguide: ${errorMessage(error)}`);
    return EXIT_ERROR;
  }

  try {
    return await runScan(args, { output, paint }, dependencies);
  } catch (error) {
    const code = isHoneyguideError(error) ? ` [${error.code}]` : '';
    output.error(`honeyguide: ${errorMessage(error)}${code}`);
    return EXIT_ERROR;
  }
}

function scanOptionsFrom(args: ParsedArgs, transport: FetchLike | undefined): ReadinessOptions {
  return {
    ...(transport === undefined ? {} : { fetch: transport as typeof fetch }),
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
  return `  scanning ${args.target}: about 40 polite requests plus redirect hops${dom}, at most ${seconds}s`;
}

async function runScan(
  args: ParsedArgs,
  renderer: Renderer,
  dependencies: MainDependencies,
): Promise<number> {
  const transport = dependencies.fetch;
  const { output, paint } = renderer;
  if (!args.json) output.error(paint(DIM, banner(args)));

  const report = await checkReadiness(args.target, scanOptionsFrom(args, transport));
  const dom = args.dom
    ? await domPhase(args, report, transport, dependencies.jsdom ?? (() => import('jsdom')))
    : null;
  const failed = gateFails(report, args.gate);

  if (args.json) {
    output.log(JSON.stringify({ ...report, dom }, null, 2));
    return failed ? EXIT_GATE_FAILED : EXIT_OK;
  }

  renderReport(report, dom, renderer);
  if (failed) {
    const detail = `${describeGate(args.gate)} (got ${report.score}, ${report.tier})`;
    output.error(paint(RED, `  gate failed: ${detail}`));
  }
  return failed ? EXIT_GATE_FAILED : EXIT_OK;
}

interface Renderer {
  readonly output: OutputStream;
  readonly paint: (code: string, text: string) => string;
}

export interface DomSummary {
  readonly error?: string;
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

function renderReport(report: ReadinessReport, dom: DomSummary | null, renderer: Renderer): void {
  const { output, paint } = renderer;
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
  transport: FetchLike | undefined,
  loadJsdom: JsdomLoader,
): Promise<DomSummary> {
  const total = args.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const remaining = total - report.coverage.elapsedMs;
  if (remaining < MIN_DOM_DEADLINE_MS) {
    return { error: `DOM scan skipped: the audit used the whole ${total}ms deadline` };
  }
  // The same pinned transport the audit used, unless one was injected: `--dom`
  // is not a side door around address pinning any more than around the budget.
  const policy = new UrlPolicy({ allowPrivateAddresses: args.allowPrivateAddresses });
  const chosen = await transportFor(transport, policy);
  try {
    return await runDomScan({
      site: report.site,
      policy,
      fetchImpl: chosen.fetch,
      deadlineMs: remaining,
      timeoutMs: args.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      styleSheets: args.styleSheets,
      loadJsdom,
    });
  } finally {
    await chosen.close();
  }
}

/** An injected transport as given, or the pinned default, behind one shape. */
async function transportFor(
  transport: FetchLike | undefined,
  policy: UrlPolicy,
): Promise<PinnedFetch> {
  if (transport !== undefined) return { fetch: transport, close: () => Promise.resolve() };
  return createPinnedFetch({ policy });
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
interface DomScanOptions {
  readonly site: string;
  readonly policy: UrlPolicy;
  readonly fetchImpl: FetchLike;
  /** The same wall-clock limit the banner promised, not a second hidden one. */
  readonly deadlineMs: number;
  readonly timeoutMs: number;
  /** False for `--no-style-sheets`: the scan then sends one request, for the home page. */
  readonly styleSheets: boolean;
  readonly loadJsdom: JsdomLoader;
}

async function runDomScan(options: DomScanOptions): Promise<DomSummary> {
  const { site } = options;
  let JSDOM: typeof JsdomConstructor;
  try {
    ({ JSDOM } = await options.loadJsdom());
  } catch {
    return { error: 'jsdom not installed: run `npm i -D jsdom` to enable --dom' };
  }

  try {
    const budget = new ScanBudget({
      deadlineMs: options.deadlineMs,
      maxTotalBytes: DOM_HTML_CAP + MAX_STYLE_SHEET_TOTAL_BYTES,
      maxRequests: DOM_PAGE_REQUESTS + MAX_STYLE_SHEET_REQUESTS,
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
    const response = await client.get(site, { headers: { accept: 'text/html' } });
    if (!response.ok) {
      const reason = response.failure?.message ?? `HTTP ${response.status}`;
      return { error: `DOM scan skipped: ${reason}` };
    }

    const { scan } = await import('../index.js');
    // The URL that answered, so a relative sheet URL resolves as in a browser.
    const dom = new JSDOM(response.body, { url: response.url });
    try {
      const major = jsdomMajor(dom.window as unknown as Window);
      if (major !== undefined && major < JSDOM_WITH_CASCADE) {
        return {
          error:
            `DOM scan skipped: jsdom ${major} gives findings that a browser does not give. ` +
            `Run \`npm i -D jsdom@latest\` (${JSDOM_WITH_CASCADE} or later).`,
        };
      }
      const doc = dom.window.document;
      const sheets = options.styleSheets
        ? await loadStyleSheets(doc, client)
        : { read: 0, unread: countStyleSheets(doc) };
      const results = scan(doc);
      return {
        violations: results.violations.map((finding) => ({
          id: finding.id,
          agentImpact: finding.honeyguide.agentImpact,
          nodes: finding.nodes.length,
        })),
        incomplete: results.incomplete.map((finding) => ({
          id: finding.id,
          nodes: finding.nodes.length,
        })),
        readStyleSheets: sheets.read,
        unreadStyleSheets: sheets.unread,
        requests: budget.snapshot().requestsMade,
        hosts: [...hosts],
      };
    } finally {
      dom.window.close();
    }
  } catch (error) {
    return { error: `DOM scan failed: ${errorMessage(error)}` };
  }
}
