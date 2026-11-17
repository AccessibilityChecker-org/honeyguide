import { InvalidArgumentError } from '../errors.js';
import { assertNonEmptyString } from '../validate.js';
import { CHECK_DEFINITIONS } from './checks/registry.js';
import { buildPageContext } from './context.js';
import type { OriginContext } from './context.js';
import { validateOptions } from './options.js';
import type { ScanEntry } from './options.js';
import { runCheckAt } from './pipeline/check-runner.js';
import { originPhase } from './pipeline/origin-step.js';
import { pageReport, rateLimitWarnings } from './pipeline/page-report.js';
import { withTransport } from './pipeline/transport.js';
import type {
  CheckVerification,
  ReadinessOptions,
  ReadinessReport,
  ScanCoverage,
} from './report.js';
import type { ResolvedReadinessOptions } from './scan-types.js';

/**
 * Normalise a bare domain or a URL into an origin.
 *
 * @throws {InvalidArgumentError} `site` is not a string, is empty, or is not a domain or URL
 */
export function normaliseSite(site: unknown): string {
  return siteOrigin(site, 'normaliseSite');
}

/** The origin of `site`. An argument error names `entry` in its path. */
function siteOrigin(site: unknown, entry: ScanEntry | 'normaliseSite'): string {
  assertNonEmptyString(site, `${entry}(site)`);
  const trimmed = site.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    return new URL(withScheme).origin;
  } catch {
    throw new InvalidArgumentError(
      `"${trimmed}" is not a domain or URL Honeyguide can scan. Try example.com or https://example.com.`,
      { details: { path: `${entry}(site)` } },
    );
  }
}

/**
 * Audit a site's agent readiness.
 *
 * @throws {InvalidArgumentError}   an option is the wrong type or out of range, or `site` is
 *                                  not a domain or URL
 * @throws {TargetUnreachableError} the homepage could not be fetched at all
 * @throws {TargetBlockedError}     the site answered the scanner with a block or a bot challenge
 * @throws {UrlRefusedError}        the target itself is not a permitted destination
 * @throws {AbortedError}           the caller aborted the scan with `options.signal`
 */
export async function checkReadiness(
  site: string,
  options?: ReadinessOptions,
): Promise<ReadinessReport> {
  const validated = validateOptions(options, 'checkReadiness');
  const origin = siteOrigin(site, 'checkReadiness');
  return withTransport(validated, async (http) => {
    const originContext = await originPhase(http, origin, validated.resolved);
    return pageReport(http, {
      originContext,
      pageUrl: origin,
      resolved: validated.resolved,
      originRequests: 0,
    });
  });
}

/**
 * The origin-level half of a scan, reusable for the pages of one site while its robots.txt,
 * well-known documents and trust pages stay the same.
 *
 * @throws the same errors as `checkReadiness`.
 */
export async function scanOrigin(site: string, options?: ReadinessOptions): Promise<OriginScan> {
  const validated = validateOptions(options, 'scanOrigin');
  const origin = siteOrigin(site, 'scanOrigin');
  return withTransport(validated, async (http) => {
    const context = await originPhase(http, origin, validated.resolved);
    const snapshot = http.budget.snapshot();
    return {
      origin: context.origin,
      finalOrigin: context.finalOrigin,
      checkedAt: new Date().toISOString(),
      coverage: {
        pagesSampled: 1 + context.readable.length,
        requestsMade: snapshot.requestsMade,
        bytesRead: snapshot.bytesRead,
        elapsedMs: http.budget.elapsedMs,
      },
      warnings: [...context.warnings, ...rateLimitWarnings(context.rateLimited)],
      state: sealState({ context, resolved: validated.resolved }),
    };
  });
}

/**
 * Audit one page of an origin that `scanOrigin` scanned. `probe`, `uaProbes` and
 * `interiorPageLimit` have no effect here.
 *
 * @throws {InvalidArgumentError} when `url` is not on the scanned origin.
 */
export async function scanPage(
  url: string,
  origin: OriginScan,
  options?: ReadinessOptions,
): Promise<ReadinessReport> {
  const validated = validateOptions(options, 'scanPage');
  const pageUrl = pageOn(url, origin.origin);
  const state = openState(origin.state);
  const resolved: ResolvedReadinessOptions = {
    ...validated.resolved,
    probe: state.resolved.probe,
    uaProbes: state.resolved.uaProbes,
    interiorPageLimit: state.resolved.interiorPageLimit,
  };
  return withTransport(validated, (http) =>
    pageReport(http, {
      originContext: state.context,
      pageUrl,
      resolved,
      originRequests: origin.coverage.requestsMade,
    }),
  );
}

/**
 * Run one check on the homepage of a site, to confirm one fix.
 *
 * The scan first sends the request for the homepage only. A check that reads
 * only that page then has its result after one request. A check that needs
 * another file of the site is unmeasured after that step, so the scan runs
 * once more with each request of `checkReadiness`. The result is the result
 * that `checkReadiness` gives for the check. The `probe` option does not apply.
 *
 * @throws {InvalidArgumentError} when no check has the id `checkId`
 * @throws the same errors as `checkReadiness`
 */
export async function verifyCheck(
  site: string,
  checkId: string,
  options?: ReadinessOptions,
): Promise<CheckVerification> {
  const validated = validateOptions(options, 'verifyCheck');
  const origin = siteOrigin(site, 'verifyCheck');
  const position = CHECK_DEFINITIONS.findIndex((check) => check.id === checkId);
  const definition = CHECK_DEFINITIONS[position];
  if (definition === undefined) {
    throw new InvalidArgumentError(
      `verifyCheck(checkId): no check has the id ${JSON.stringify(checkId)}. ` +
        `The ids are: ${CHECK_DEFINITIONS.map((check) => check.id).join(', ')}`,
      { details: { checkId } },
    );
  }

  const run = async (homepageOnly: boolean): Promise<CheckVerification> => {
    const resolved = { ...validated.resolved, probe: false, homepageOnly };
    return withTransport(validated, async (http) => {
      const originContext = await originPhase(http, origin, resolved);
      const page = { url: origin, response: originContext.home };
      const context = buildPageContext(http, originContext, page, resolved);
      return {
        site: origin,
        finalUrl: new URL(originContext.home.url).href,
        check: await runCheckAt(context, definition, position),
        requestsMade: http.budget.snapshot().requestsMade,
      };
    });
  };

  const quick = await run(true);
  if (quick.check.unmeasured !== true) return quick;
  const full = await run(false);
  return { ...full, requestsMade: quick.requestsMade + full.requestsMade };
}

/** The result of `scanOrigin`: the reusable half of a scan. */
export interface OriginScan {
  readonly origin: string;
  /** The origin of the final homepage URL, which can differ (apex to www). */
  readonly finalOrigin: string;
  readonly checkedAt: string;
  readonly coverage: Pick<
    ScanCoverage,
    'pagesSampled' | 'requestsMade' | 'bytesRead' | 'elapsedMs'
  >;
  readonly warnings: readonly string[];
  /**
   * The data that `scanPage` reads. A caller can store it and give it to `scanPage`, but cannot
   * read it.
   */
  readonly state: OriginState;
}

declare const originStateBrand: unique symbol;

/** The scan state of an origin. Opaque: only `scanOrigin` makes one, and only `scanPage` reads it. */
export interface OriginState {
  readonly [originStateBrand]: never;
}

/** What an `OriginState` holds. The package does not publish this shape. */
interface OpenOriginState {
  readonly context: OriginContext;
  readonly resolved: ResolvedReadinessOptions;
}

function sealState(state: OpenOriginState): OriginState {
  return state as unknown as OriginState;
}

function openState(state: OriginState): OpenOriginState {
  return state as unknown as OpenOriginState;
}

function pageOn(url: unknown, origin: string): string {
  assertNonEmptyString(url, 'scanPage(url)');
  let parsed: URL;
  try {
    parsed = new URL(url.trim(), `${origin}/`);
  } catch {
    throw new InvalidArgumentError(`scanPage(url) is not a URL: ${JSON.stringify(url)}`);
  }
  if (parsed.origin !== origin) {
    throw new InvalidArgumentError(
      `scanPage(url) must be on ${origin}; ${parsed.origin} is a different origin, so scan it with scanOrigin first`,
    );
  }
  parsed.hash = '';
  return parsed.toString().replace(/\/$/, (slash) => (parsed.pathname === '/' ? '' : slash));
}
