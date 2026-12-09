/**
 * `--json-file` and `--sarif-file`: one scan writes the JSON report and the SARIF log to files,
 * whatever the format on stdout. A CI job then needs one scan for a summary, a baseline and a
 * code scanning upload.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, it } from 'vitest';

import { CLI_SCAN_ARGS, runCli } from '../support/cli.js';

let directory = '';

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'honeyguide-files-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

interface Report {
  readonly score: number;
  readonly tier: string;
  readonly checks: readonly unknown[];
}

interface Sarif {
  readonly version: string;
  readonly runs: readonly [{ readonly properties: { score: number; tier: string } }];
}

describe('CLI: --json-file and --sarif-file', () => {
  it('writes both files from the scan that prints markdown on stdout', async () => {
    const jsonFile = join(directory, 'report.json');
    const sarifFile = join(directory, 'report.sarif');
    const run = await runCli([
      ...CLI_SCAN_ARGS,
      '--format=markdown',
      `--json-file=${jsonFile}`,
      `--sarif-file=${sarifFile}`,
    ]);
    assert.equal(run.code, 0, run.err.join('\n'));
    assert.match(run.out.join('\n'), /^#/m, 'stdout holds the markdown report');

    const report = JSON.parse(readFileSync(jsonFile, 'utf8')) as Report;
    const sarif = JSON.parse(readFileSync(sarifFile, 'utf8')) as Sarif;
    assert.ok(report.checks.length > 0);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].properties.score, report.score);
    assert.equal(sarif.runs[0].properties.tier, report.tier);
  });

  it('writes a JSON report that a later scan takes as --baseline', async () => {
    const jsonFile = join(directory, 'baseline.json');
    assert.equal((await runCli([...CLI_SCAN_ARGS, `--json-file=${jsonFile}`])).code, 0);
    const second = await runCli([...CLI_SCAN_ARGS, `--baseline=${jsonFile}`]);
    assert.equal(second.code, 0, second.err.join('\n'));
  });

  it('refuses a directory that does not exist before it sends a request', async () => {
    const run = await runCli([
      ...CLI_SCAN_ARGS,
      `--sarif-file=${join(directory, 'no', 'x.sarif')}`,
    ]);
    assert.equal(run.code, 2);
    assert.deepEqual(run.requests, []);
    assert.match(run.err.join('\n'), /--sarif-file: the directory of .* does not exist/);
  });
});
