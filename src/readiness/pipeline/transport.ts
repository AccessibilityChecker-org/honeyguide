import { AbortedError } from '../../errors.js';
import { ScanBudget } from '../../net/budget.js';
import { HttpClient } from '../../net/http-client.js';
import { createPinnedFetch } from '../../net/pinned-fetch.js';
import type { ValidatedOptions } from '../options.js';

/**
 * Build the transport, budget and client for one call, and close the transport at the end. The
 * signal of the caller decides whether the scan was aborted: a transport can hide the abort reason.
 */
export async function withTransport<T>(
  validated: ValidatedOptions,
  work: (http: HttpClient) => Promise<T>,
): Promise<T> {
  const { resolved, fetchImpl, policy, signal, userAgent, pinResolvedAddress } = validated;
  const pinned = pinResolvedAddress
    ? await createPinnedFetch({ policy, connectTimeoutMs: resolved.timeoutMs })
    : null;
  const budget = new ScanBudget({
    deadlineMs: resolved.deadlineMs,
    maxTotalBytes: resolved.maxTotalBytes,
    maxRequests: resolved.maxRequests,
    ...(signal === undefined ? {} : { signal }),
  });
  const http = new HttpClient({
    fetchImpl: pinned?.fetch ?? fetchImpl,
    policy,
    budget,
    userAgent,
    requestTimeoutMs: resolved.timeoutMs,
    maxConcurrent: resolved.maxConcurrent,
    defaultMaxBytes: resolved.maxResponseBytes,
  });
  const outcome = await work(http).then(
    (data) => ({ ok: true as const, data }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const aborted = budget.aborted;
  await pinned?.close();
  if (aborted) throw new AbortedError();
  if (!outcome.ok) throw outcome.error;
  return outcome.data;
}
