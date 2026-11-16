/**
 * The `onProgress` option of the readiness scan: which event the scan gives,
 * and when.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { CHECKS, checkReadiness, scanOrigin, scanPage } from '../../src/readiness/index.js';
import type { ReadinessOptions, ScanProgress } from '../../src/readiness/index.js';
import { honeyguideError } from '../support/errors.js';
import { GOOD_ROUTES } from '../support/fixtures.js';
import { stubResolver } from '../support/net.js';
import { routedFetch, withFixedProbePaths } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

const SITE = 'https://store.example';

interface Seen {
  readonly progress: ScanProgress;
  /** The requests that the scan sent before this event. */
  readonly requests: number;
}

function recorder(routes: Routes = GOOD_ROUTES): { options: ReadinessOptions; seen: Seen[] } {
  const routed = routedFetch(routes);
  const seen: Seen[] = [];
  return {
    seen,
    options: {
      fetch: routed.fetch,
      resolveDns: stubResolver({}),
      onProgress: (progress) => seen.push({ progress, requests: routed.requests.length }),
    },
  };
}

describe('readiness: onProgress', () => {
  it('gives the homepage phase before the first request, then the site phase', async () => {
    const { options, seen } = recorder();
    await checkReadiness(SITE, options);
    assert.deepEqual(seen[0], { progress: { phase: 'homepage' }, requests: 0 });
    assert.deepEqual(seen[1], { progress: { phase: 'site' }, requests: 1 });
  });

  it('gives one event for each check, in the order of the report, after the site phase', async () => {
    const { options, seen } = recorder();
    const report = await checkReadiness(SITE, options);
    const events = seen.map((entry) => entry.progress);
    assert.deepEqual(
      events.slice(2),
      report.checks.map((check, index) => ({
        phase: 'check',
        id: check.id,
        name: check.name,
        index: index + 1,
        total: CHECKS.length,
      })),
    );
  });

  it('gives the probe phase only for a scan with `probe`', async () => {
    const phasesOf = async (probe: boolean): Promise<string[]> => {
      const { options, seen } = recorder();
      await checkReadiness(SITE, { ...options, probe });
      return [...new Set(seen.map((entry) => entry.progress.phase))];
    };
    assert.deepEqual(await phasesOf(false), ['homepage', 'site', 'check']);
    assert.deepEqual(await phasesOf(true), ['homepage', 'site', 'probe', 'check']);
  });

  it('gives the phases of the origin to `scanOrigin` and the checks to `scanPage`', async () => {
    const forOrigin = recorder();
    const origin = await scanOrigin(SITE, forOrigin.options);
    assert.deepEqual(
      forOrigin.seen.map((entry) => entry.progress.phase),
      ['homepage', 'site'],
    );

    const forPage = recorder();
    await scanPage(`${SITE}/about`, origin, forPage.options);
    assert.equal(forPage.seen.length, CHECKS.length);
    assert.ok(forPage.seen.every((entry) => entry.progress.phase === 'check'));
  });

  it('gives no site phase when the homepage gives no page', async () => {
    const { options, seen } = recorder({ '/': { status: 403, chunks: ['Forbidden'] } });
    await assert.rejects(checkReadiness(SITE, options), honeyguideError('TARGET_BLOCKED'));
    assert.deepEqual(
      seen.map((entry) => entry.progress),
      [{ phase: 'homepage' }],
    );
  });

  it('gives the same report when the callback throws, and when it returns a rejected promise', async () => {
    const scan = async (onProgress: ReadinessOptions['onProgress']): Promise<unknown> => {
      const { options } = recorder();
      const report = await checkReadiness(SITE, {
        ...options,
        ...(onProgress === undefined ? {} : { onProgress }),
      });
      return withFixedProbePaths({
        ...report,
        checkedAt: '',
        coverage: { ...report.coverage, elapsedMs: 0 },
      });
    };
    const plain = await scan(undefined);
    const throwing = await scan(() => {
      throw new Error('the progress bar is closed');
    });
    assert.deepEqual(throwing, plain);

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    try {
      const asynchronous = (async () => {
        throw new Error('the progress bar is closed');
      }) as unknown as ReadinessOptions['onProgress'];
      assert.deepEqual(await scan(asynchronous), plain);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    assert.deepEqual(rejections, []);
  });

  it('refuses a value that is not a function', async () => {
    const { options } = recorder();
    await assert.rejects(
      checkReadiness(SITE, { ...options, onProgress: 'yes' as unknown as () => void }),
      honeyguideError('INVALID_ARGUMENT', {
        path: 'checkReadiness(options).onProgress',
        expected: 'a function',
      }),
    );
  });
});
