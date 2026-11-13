/**
 * The error classes a caller can catch.
 *
 * A caller that embeds the scanner tells one failure from another with
 * `instanceof` or with `code`. Both are public, so both are held here against
 * the package entry point, not against the internal module.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import * as honeyguide from '../../src/index.js';
import {
  BudgetExceededError,
  HoneyguideError,
  TargetUnreachableError,
  UrlRefusedError,
} from '../../src/index.js';
import { GOOD_ROUTES } from '../support/fixtures.js';
import { requireCheck, scanRoutes, scanWithFetch } from '../support/readiness.js';

async function rejection(scan: Promise<unknown>): Promise<unknown> {
  return scan.then(
    () => assert.fail('the scan returned a report'),
    (error: unknown) => error,
  );
}

describe('errors: the package entry point exports each class', () => {
  const CODE_BY_CLASS = {
    InvalidArgumentError: 'INVALID_ARGUMENT',
    UrlRefusedError: 'URL_REFUSED',
    TargetUnreachableError: 'TARGET_UNREACHABLE',
    DeadlineExceededError: 'DEADLINE_EXCEEDED',
    BudgetExceededError: 'BUDGET_EXCEEDED',
    AbortedError: 'ABORTED',
    UnsupportedEnvironmentError: 'UNSUPPORTED_ENVIRONMENT',
  } as const;

  for (const [name, code] of Object.entries(CODE_BY_CLASS)) {
    it(`${name} carries ${code}`, () => {
      const ErrorClass = (honeyguide as Record<string, unknown>)[name] as
        | (new (...parts: string[]) => HoneyguideError)
        | undefined;
      assert.equal(typeof ErrorClass, 'function', `${name} is not exported`);
      if (ErrorClass === undefined) return;
      // `UrlRefusedError` takes a reason first; a second string is its message.
      const error = new ErrorClass('first', 'second');
      assert.ok(error instanceof HoneyguideError);
      assert.equal(error.name, name);
      assert.equal(error.code, code);
    });
  }
});

describe('errors: a request that the URL policy refused', () => {
  it('leaves the check unmeasured, because the refusal says nothing about the site', async () => {
    const report = await scanRoutes(
      'https://store.example',
      {
        ...GOOD_ROUTES,
        '/llms.txt': { status: 302, headers: { location: 'http://10.0.0.5/llms.txt' } },
      },
      { uaProbes: false },
    );
    const llms = requireCheck(report, 'llms-txt');
    assert.equal(llms.status, 'na', llms.evidence);
    assert.equal(llms.unmeasured, true);
  });
});

describe('errors: a scan throws the class that names the failure', () => {
  it('throws BudgetExceededError when the request budget covers too little to score', async () => {
    const error = await rejection(
      scanRoutes('https://store.example', GOOD_ROUTES, { maxRequests: 1, uaProbes: false }),
    );
    assert.ok(error instanceof BudgetExceededError, String(error));
    assert.equal(error.code, 'BUDGET_EXCEEDED');
    assert.match(error.message, /request budget|maxRequests/);
  });

  it('throws TargetUnreachableError when no connection to the homepage succeeds', async () => {
    const refuse = (async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    }) as unknown as typeof fetch;
    const error = await rejection(scanWithFetch('https://down.example', refuse));
    assert.ok(error instanceof TargetUnreachableError, String(error));
    assert.equal(error.code, 'TARGET_UNREACHABLE');
    assert.equal(error.details['kind'], 'network');
    assert.match(error.message, /could not reach https:\/\/down\.example .*ECONNREFUSED/);
  });

  it('throws UrlRefusedError, not TargetUnreachableError, for a private address', async () => {
    const neverCalled = (async () => {
      throw new Error('the scanner should not have connected');
    }) as unknown as typeof fetch;
    const error = await rejection(scanWithFetch('http://10.0.0.5', neverCalled));
    assert.ok(error instanceof UrlRefusedError, String(error));
    assert.ok(!(error instanceof TargetUnreachableError));
    assert.equal(error.code, 'URL_REFUSED');
    assert.equal(error.reason, 'non-public-address');
  });
});
