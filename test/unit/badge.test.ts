import assert from 'node:assert/strict';

import { describe, it } from 'vitest';

import { badgeMarkdown, badgeUrl } from '../../src/cli/badge.js';
import { CLI_SCAN_ARGS, runCli } from '../support/cli.js';

describe('README badge', () => {
  it('puts the score and the colour of the tier in a shields.io URL', () => {
    assert.equal(
      badgeUrl(89.5, 'agent-ready'),
      'https://img.shields.io/badge/honeyguide-89.5%2F100-brightgreen',
    );
    assert.equal(badgeUrl(12, 'not-ready'), 'https://img.shields.io/badge/honeyguide-12%2F100-red');
  });

  it('links the badge to the repository', () => {
    assert.match(
      badgeMarkdown(47.2, 'struggling'),
      /^\[!\[Honeyguide score: 47\.2 \/ 100\]\(https:\/\/img\.shields\.io\/badge\/honeyguide-47\.2%2F100-orange\)\]\(https:\/\/github\.com\/AccessibilityChecker-org\/honeyguide\)$/,
    );
  });

  it('is printed after a text report, and not in a machine format', async () => {
    const text = await runCli(CLI_SCAN_ARGS);
    assert.match(text.out.join('\n'), /Add this badge to your README/);
    assert.match(text.out.join('\n'), /img\.shields\.io\/badge\/honeyguide-/);
    for (const format of ['--json', '--sarif', '--format=markdown']) {
      const run = await runCli([...CLI_SCAN_ARGS, format]);
      assert.doesNotMatch(run.out.join('\n'), /shields\.io/, format);
    }
  });
  it('omits the README badge with --no-badge', async () => {
    const run = await runCli([...CLI_SCAN_ARGS, '--no-badge']);
    assert.doesNotMatch(run.out.join('\n'), /shields\.io|Add this badge to your README/);
  });

});
