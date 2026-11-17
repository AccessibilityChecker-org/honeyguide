import { errorMessage } from '../../errors.js';
import type { HttpClient } from '../../net/http-client.js';
import { isRecord } from '../../validate.js';
import { classifyAccess } from '../bot-protection.js';
import { CHECK_DEFINITIONS } from '../checks/registry.js';
import { buildPageContext } from '../context.js';
import type { OriginContext } from '../context.js';
import { collectEmerging } from '../emerging.js';
import { roundToTenth, scoreBuckets } from '../scoring/buckets.js';
import { computeProfiles } from '../scoring/profiles.js';
import { applyTier } from '../scoring/tiers.js';
import { SCORING_VERSION } from '../scoring/version.js';
import type { PageProbeResult, ReadinessReport } from '../report.js';
import type { ResolvedReadinessOptions, ScanContext } from '../scan-types.js';
import { assertReadable } from './access.js';
import { runChecks } from './check-runner.js';
import { assertEnoughMeasured, assertSomethingMeasured } from './coverage.js';

export interface PageScan {
  readonly originContext: OriginContext;
  readonly pageUrl: string;
  readonly resolved: ResolvedReadinessOptions;
  /** The requests of the origin scan, so a page report states the full cost. */
  readonly originRequests: number;
}

export async function pageReport(http: HttpClient, scan: PageScan): Promise<ReadinessReport> {
  const { originContext, pageUrl, resolved, originRequests } = scan;
  const isHomepage = pageUrl === originContext.origin;
  // `checkReadiness` runs both phases on this client, so the counter already holds the 429s of the
  // origin.
  const rateLimitedBefore = http.rateLimited;
  const response = isHomepage
    ? originContext.home
    : await http.get(pageUrl, { maxBytes: resolved.maxResponseBytes });
  const context = buildPageContext(http, originContext, { url: pageUrl, response }, resolved);
  // The origin checks alone pass the two-thirds rule, so a blocked page would get a score. Before
  // the checks, because some of them send requests.
  assertReadable(response, classifyAccess(response, context.document.text.length), {
    origin: originContext.origin,
    ...(isHomepage ? {} : { page: pageUrl }),
  });

  const checks = await runChecks(context);
  await runPageProbe(context, pageUrl);

  noteExhaustedBudget(context);
  noteRefusedRequests(context);
  context.warnings.push(
    ...rateLimitWarnings(originContext.rateLimited + http.rateLimited - rateLimitedBefore),
  );
  noteDisabledProbes(context);
  assertSomethingMeasured(context, checks);
  assertEnoughMeasured(context, checks);

  const emerging = collectEmerging(context);
  const buckets = scoreBuckets(checks, emerging);
  const score = Math.min(
    100,
    roundToTenth(buckets.core.earned + buckets.extended.earned + buckets.emerging.points),
  );
  const { tier, label, tierNote } = applyTier(score, checks);
  const snapshot = http.budget.snapshot();

  return {
    version: 1,
    scoringVersion: SCORING_VERSION,
    site: originContext.origin,
    finalUrl: new URL(response.url).href,
    ...(isHomepage ? {} : { page: pageUrl }),
    checkedAt: new Date().toISOString(),
    access: 'ok',
    score,
    tier,
    label,
    ...(tierNote === null ? {} : { tierNote }),
    warnings: context.warnings,
    coverage: {
      checks: CHECK_DEFINITIONS.length,
      pagesSampled: 1 + context.interiorPages.length,
      unmeasured: checks.filter((check) => check.unmeasured === true).length,
      requestsMade: snapshot.requestsMade + originRequests,
      bytesRead: snapshot.bytesRead,
      elapsedMs: http.budget.elapsedMs,
    },
    buckets,
    checks,
    profiles: computeProfiles(checks),
    ...(context.mcpReport === null ? {} : { mcp: context.mcpReport }),
  };
}

async function runPageProbe(context: ScanContext, pageUrl: string): Promise<void> {
  const hook = context.options.probePage;
  if (hook === null) return;
  try {
    // The request timeout limits the wait, and the scan deadline limits it further.
    const limitMs = context.options.timeoutMs;
    using request = context.budget.signalForRequest(limitMs);
    const probed = await context.budget.race(
      hook(pageUrl, { signal: request.signal }),
      'probePage hook',
      limitMs,
    );
    context.pageProbe = asPageProbe(probed, context.warnings);
  } catch (error) {
    context.warnings.push(`the supplied probePage hook failed: ${errorMessage(error)}`);
  }
}

/** The result of the browser hook, validated: a malformed result counts as no result. */
function asPageProbe(value: unknown, warnings: string[]): PageProbeResult | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    warnings.push('the supplied probePage hook did not return an object: ignoring it');
    return null;
  }
  const tools = value['tools'];
  if (tools === undefined) return { tools: [] };
  if (!Array.isArray(tools)) {
    warnings.push('the supplied probePage hook returned a non-array `tools`: ignoring it');
    return null;
  }
  return { tools: tools.filter(isRecord).map(toProbedTool) };
}

function toProbedTool(tool: Record<string, unknown>): { name?: string; description?: string } {
  return {
    ...(typeof tool['name'] === 'string' ? { name: tool['name'] } : {}),
    ...(typeof tool['description'] === 'string' ? { description: tool['description'] } : {}),
  };
}

function noteExhaustedBudget(context: ScanContext): void {
  const reason = context.budget.exhaustionReason;
  if (reason === null) return;
  context.warnings.push(
    `the scan stopped early because ${reason}: some evidence may be incomplete`,
  );
}

/**
 * Without the user-agent probes, `agent-ua-reachability` leaves the core denominator. The report
 * says so, because the score does not compare with a normal score.
 */
function noteDisabledProbes(context: ScanContext): void {
  if (context.uaProbes !== null) return;
  context.warnings.push(
    'user-agent probes were disabled, so whether AI crawlers are blocked was not measured: ' +
      'the score is not comparable to a scan with them on',
  );
}

/** A scan that refused requests says so: an abandoned origin, or a refused destination. */
function noteRefusedRequests(context: ScanContext): void {
  if (context.budget.refusals === 0) return;
  if (context.budget.exhaustionReason !== null) return;
  context.warnings.push(
    `${context.budget.refusals} request(s) were not sent (an unreachable origin, ` +
      'or a destination the URL policy refused): the checks that needed them are unmeasured',
  );
}

export function rateLimitWarnings(count: number): string[] {
  if (count === 0) return [];
  return [
    `${count} request(s) were rate limited (HTTP 429) and got no answer within the retry ` +
      'policy: the checks that needed them are unmeasured',
  ];
}
