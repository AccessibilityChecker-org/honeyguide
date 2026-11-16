/**
 * The `--baseline` option of the CLI: the comparison with the report of an
 * earlier scan, and each exit code that the option can give.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';

import { SCORING_VERSION } from '../../src/readiness/index.js';
import { CLI_SCAN_ARGS, runCli } from '../support/cli.js';

interface JsonReport {
  readonly score: number;
  readonly scoringVersion: number;
  readonly checks: readonly { id: string; status: string }[];
  readonly baseline: unknown;
}

let directory: string;
/** The `--json` output of a scan of the routes of this file. */
let current: JsonReport;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'honeyguide-baseline-'));
  const run = await runCli([...CLI_SCAN_ARGS, '--json']);
  current = JSON.parse(run.out.join('\n')) as JsonReport;
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

let files = 0;

/** A baseline file with this content, and the argument that names it. */
async function baselineOf(content: unknown): Promise<string> {
  files += 1;
  const path = join(directory, `baseline-${files}.json`);
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
  return `--baseline=${path}`;
}

describe('CLI: --baseline', () => {
  it('exits 0 with no change against the report of the same site', async () => {
    const run = await runCli([...CLI_SCAN_ARGS, await baselineOf(current)]);
    assert.equal(run.code, 0, run.err.join('\n'));
    const report = run.out.join('\n');
    assert.match(report, /Change from the baseline/);
    assert.ok(report.includes(`score ${current.score}, was ${current.score} (no change)`), report);
    assert.doesNotMatch(run.err.join('\n'), /gate failed/);
  });

  it('exits 0 for a higher score, and shows the change', async () => {
    const lower = Math.round((current.score - 12.5) * 10) / 10;
    const run = await runCli([...CLI_SCAN_ARGS, await baselineOf({ ...current, score: lower })]);
    assert.equal(run.code, 0, run.err.join('\n'));
    assert.ok(
      run.out.join('\n').includes(`score ${current.score}, was ${lower} (+12.5)`),
      run.out.join('\n'),
    );
  });

  it('accepts a baseline score of 0', async () => {
    const run = await runCli([...CLI_SCAN_ARGS, await baselineOf({ ...current, score: 0 })]);
    assert.equal(run.code, 0, run.err.join('\n'));
  });

  it('skips an entry of `checks` in the baseline that is not a check', async () => {
    const checks = [null, 'llms-txt', { id: 7, status: 'pass' }, ...current.checks];
    const run = await runCli([...CLI_SCAN_ARGS, await baselineOf({ ...current, checks })]);
    assert.equal(run.code, 0, run.err.join('\n'));
    assert.doesNotMatch(run.out.join('\n'), /→/);
  });

  it('exits 1 for a lower score, and says so on stderr', async () => {
    const higher = Math.round((current.score + 0.1) * 10) / 10;
    const run = await runCli([...CLI_SCAN_ARGS, await baselineOf({ ...current, score: higher })]);
    assert.equal(run.code, 1);
    assert.ok(
      run.out.join('\n').includes(`score ${current.score}, was ${higher} (-0.1)`),
      run.out.join('\n'),
    );
    assert.ok(
      run.err.some((line) =>
        line.includes(
          `gate failed: the score ${current.score} is lower than the baseline score ${higher}`,
        ),
      ),
      run.err.join('\n'),
    );
  });

  it('exits 1 for a lower score also when the --fail-on gate passes', async () => {
    const run = await runCli([
      ...CLI_SCAN_ARGS,
      '--fail-on=0',
      await baselineOf({ ...current, score: 100 }),
    ]);
    assert.equal(run.code, 1);
  });

  it('lists each check with another status than in the baseline', async () => {
    const llmsTxt = current.checks.find((check) => check.id === 'llms-txt');
    assert.equal(llmsTxt?.status, 'fail', 'the fixture has no llms.txt');
    const checks = current.checks.map((check) =>
      check.id === 'llms-txt' ? { ...check, status: 'pass' } : check,
    );
    const run = await runCli([...CLI_SCAN_ARGS, await baselineOf({ ...current, checks })]);
    const lines = run.out.filter((line) => line.includes('→'));
    assert.deepEqual(
      lines.map((line) => line.trim()),
      ['llms-txt  pass → fail'],
    );
  });

  it('adds the comparison to the --json report, and null without the option', async () => {
    assert.equal(current.baseline, null);

    const checks = current.checks.map((check) =>
      check.id === 'llms-txt' ? { ...check, status: 'pass' } : check,
    );
    const run = await runCli([
      ...CLI_SCAN_ARGS,
      '--json',
      await baselineOf({ ...current, score: 100, checks }),
    ]);
    assert.equal(run.code, 1);
    assert.equal(run.out.length, 1, 'stdout holds exactly one document');
    const report = JSON.parse(run.out[0] ?? '') as JsonReport;
    assert.equal(report.score, current.score);
    assert.deepEqual(report.baseline, {
      score: 100,
      scoreChange: Math.round((current.score - 100) * 10) / 10,
      checks: [{ id: 'llms-txt', from: 'pass', to: 'fail' }],
    });
  });

  it('ignores a status in the baseline that is not a status of a check', async () => {
    const checks = current.checks.map((check) =>
      check.id === 'llms-txt' ? { ...check, status: '\u001b[2Jpass' } : check,
    );
    const run = await runCli([...CLI_SCAN_ARGS, await baselineOf({ ...current, checks })]);
    assert.equal(run.code, 0);
    assert.doesNotMatch(run.out.join('\n'), /→/);
  });
});

describe('CLI: --baseline refuses a file that it cannot compare, before the scan', () => {
  async function refused(argument: string, extra: readonly string[] = []): Promise<string> {
    const run = await runCli([...CLI_SCAN_ARGS, ...extra, argument]);
    assert.equal(run.code, 2, run.err.join('\n'));
    assert.deepEqual(run.requests, [], 'the command sends no request');
    if (extra.includes('--json')) {
      const document = JSON.parse(run.out.join('\n')) as { error: { code: string } };
      assert.equal(document.error.code, 'INVALID_ARGUMENT');
    } else {
      assert.deepEqual(run.out, []);
    }
    return run.err.join('\n');
  }

  it('exits 2 for a file that does not exist', async () => {
    const path = join(directory, 'missing.json');
    assert.match(await refused(`--baseline=${path}`), /--baseline: cannot read .*missing\.json/);
  });

  it('exits 2 for a file that is not JSON', async () => {
    assert.match(await refused(await baselineOf('score: 80')), /is not a JSON file/);
  });

  it('exits 2 for the error document of a scan that gave no report', async () => {
    const document = { error: { code: 'TARGET_BLOCKED', message: 'could not scan' } };
    assert.match(await refused(await baselineOf(document)), /is not a report/);
  });

  it('exits 2 for a JSON value that is not an object', async () => {
    assert.match(await refused(await baselineOf([current])), /is not a report/);
  });

  it('exits 2 for a score that is not a number from 0 to 100', async () => {
    for (const score of ['80', 101, -1, null]) {
      assert.match(await refused(await baselineOf({ ...current, score })), /is not a report/);
    }
  });

  it('exits 2 for a report with another scoring version, and names both versions', async () => {
    const other = { ...current, scoringVersion: SCORING_VERSION + 1 };
    const message = await refused(await baselineOf(other));
    assert.ok(
      message.includes(
        `has scoring version ${SCORING_VERSION + 1}, and this honeyguide has scoring version ${SCORING_VERSION}`,
      ),
      message,
    );
  });

  it('exits 2 for a report from before the scoring version', async () => {
    const { scoringVersion: _removed, ...old } = current;
    assert.match(await refused(await baselineOf(old)), /has no scoring version/);
  });

  it('prints the error document with --json', async () => {
    await refused(await baselineOf('{'), ['--json']);
  });

  it('exits 2 for --baseline with no value', async () => {
    const run = await runCli([...CLI_SCAN_ARGS, '--baseline']);
    assert.equal(run.code, 2);
    assert.match(run.err.join('\n'), /--baseline needs a value/);
  });
});
