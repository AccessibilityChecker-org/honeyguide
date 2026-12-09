/**
 * A README badge with the score of a scan, as a static shields.io image. The image does not
 * change by itself: a new scan prints a new badge, and the GitHub Action can print one on each
 * run.
 */

import type { Tier } from '../readiness/report.js';

const REPOSITORY = 'https://github.com/AccessibilityChecker-org/honeyguide';

/** The colours of shields.io, from the best tier to the worst. */
const BADGE_COLOUR: Readonly<Record<Tier, string>> = {
  'agent-ready': 'brightgreen',
  operable: 'yellowgreen',
  struggling: 'orange',
  'not-ready': 'red',
};

/** The URL of the badge image. shields.io reads `-` as a separator, so a text escapes it as `--`. */
export function badgeUrl(score: number, tier: Tier): string {
  const message = encodeURIComponent(`${score}/100`).replaceAll('-', '--');
  return `https://img.shields.io/badge/honeyguide-${message}-${BADGE_COLOUR[tier]}`;
}

/** The Markdown of the badge, which links to this repository. */
export function badgeMarkdown(score: number, tier: Tier): string {
  return `[![Honeyguide score: ${score} / 100](${badgeUrl(score, tier)})](${REPOSITORY})`;
}
