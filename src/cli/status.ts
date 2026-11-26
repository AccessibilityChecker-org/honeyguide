/** The words, colours and icons that the CLI renderers use for a check status. */

import type { CheckStatus, ReadinessCheck } from '../readiness/report.js';
import { DIM, GREEN, RED, YELLOW } from './ansi.js';

/** The colour and the icon of each status in the terminal. */
export const STATUS_STYLE: Readonly<Record<CheckStatus, readonly [colour: string, icon: string]>> =
  {
    pass: [GREEN, '✓'],
    partial: [YELLOW, '~'],
    fail: [RED, '✗'],
    na: [DIM, '·'],
  };

/** The word of each status. */
export const STATUS_WORDS: Readonly<Record<CheckStatus, string>> = {
  pass: 'pass',
  partial: 'partial',
  fail: 'fail',
  na: 'does not apply',
};

/** The word of a check result. A check that the scan did not measure says so. */
export function statusWord(check: Pick<ReadinessCheck, 'status' | 'unmeasured'>): string {
  return check.unmeasured === true ? 'not measured' : STATUS_WORDS[check.status];
}

/** True when the scan ended on a URL other than the site that the user gave. */
export function wasRedirected(site: string, finalUrl: string): boolean {
  return finalUrl !== new URL(site).href;
}
