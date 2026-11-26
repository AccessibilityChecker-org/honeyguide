import {
  BudgetExceededError,
  TargetBlockedError,
  TargetUnreachableError,
  UrlRefusedError,
} from '../../errors.js';
import type { HoneyguideError } from '../../errors.js';
import type { HttpResponse, RequestFailure } from '../../net/http-client.js';
import { NO_ADDRESS_REASONS } from '../../net/url-policy.js';
import { describeBlock } from '../bot-protection.js';
import type { PageAccess } from '../scan-types.js';

/** A page that the scanner cannot fetch, or that answers with a block, is not a scan result. */
export function assertReadable(
  response: HttpResponse,
  verdict: PageAccess,
  details: { readonly origin: string; readonly page?: string },
): void {
  if (verdict.access !== 'ok') rejectUnreadable(response, verdict, details);
}

export function rejectUnreadable(
  response: HttpResponse,
  verdict: PageAccess,
  details: { readonly origin: string; readonly page?: string },
): never {
  const target = details.page ?? details.origin;
  if (verdict.access === 'unreachable') throw unreachableError(response, target);
  throw blockedError(target, verdict, details);
}

function blockedError(
  target: string,
  verdict: PageAccess,
  details: Readonly<Record<string, unknown>>,
): TargetBlockedError {
  const access = verdict.access === 'challenged' ? 'challenged' : 'forbidden';
  return new TargetBlockedError(
    { access, status: verdict.status, vendor: verdict.vendor },
    `could not scan ${target}: the site answered the scanner with ${describeBlock(verdict)}. ` +
      'A score needs a page that the scanner can read.',
    { details },
  );
}

function unreachableError(home: HttpResponse, target: string): HoneyguideError {
  const failure = home.failure;
  const reason = failure?.message ?? 'network error';

  if (failure?.kind === 'budget') {
    // A backstop: `affordableResponseCap` keeps the cap of the homepage inside the budget.
    return new BudgetExceededError(
      `could not read ${target} within the scan budget (${reason}). ` +
        'Raise maxTotalBytes/maxResponseBytes, or scan again.',
      { details: { origin: target } },
    );
  }

  if (failure?.kind === 'refused') return refusalError(failure, target);
  const kind = failure?.kind ?? 'network';
  return new TargetUnreachableError(unreachableMessage(kind, target, reason), {
    details: { origin: target, kind, access: 'unreachable' },
  });
}

function refusalError(failure: RequestFailure, target: string): HoneyguideError {
  if (NO_ADDRESS_REASONS.has(failure.reason ?? '')) {
    return new TargetUnreachableError(unreachableMessage('dns', target, failure.message), {
      details: { origin: target, kind: 'dns', access: 'unreachable' },
    });
  }
  return new UrlRefusedError(
    failure.reason ?? 'refused',
    `will not scan ${target}: ${failure.message}`,
    { details: { origin: target } },
  );
}

function unreachableMessage(kind: string, target: string, reason: string): string {
  if (kind === 'rate-limited') return `could not scan ${target}: ${reason}. Scan again later.`;
  // The request went out. A site that drops automated requests gives this result.
  if (kind === 'timeout') {
    return `could not scan ${target}: the site does not answer automated requests (${reason})`;
  }
  return `could not reach ${target} (${reason}): check the domain and try again`;
}

/** A consent or login page on another site is not the site. The site answered, so it is a block. */
export function gateError(origin: string, home: HttpResponse, host: string): TargetBlockedError {
  return new TargetBlockedError(
    { access: 'challenged', status: home.status, vendor: null },
    `could not scan ${origin}: the homepage redirected to ${host} with the address of the site ` +
      'as the place to return to, as a consent or login page does. ' +
      'A score needs a page of the site that the scanner can read.',
    { details: { origin, kind: 'gate', host } },
  );
}
