/**
 * Tests for the argument handling of the validation tools in `tools/`.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'vitest';

import { agentOutputDir, parseScanOutput } from '../../tools/validate-support.js';

const REPO_ROOT = path.resolve('/work/honeyguide');
const DEFAULT_DIR = path.resolve('/work/agent-accessibility/study/checkout-agent/output');

describe('agentOutputDir', () => {
  it('uses the default corpus when no argument is given', () => {
    assert.equal(agentOutputDir(undefined, REPO_ROOT), DEFAULT_DIR);
  });

  it('uses the default corpus for an empty argument, not the current directory', () => {
    assert.equal(agentOutputDir('', REPO_ROOT), DEFAULT_DIR);
  });

  it('uses the given directory', () => {
    assert.equal(agentOutputDir('/data/runs', REPO_ROOT), '/data/runs');
  });
});

describe('parseScanOutput', () => {
  it('returns the scanned run', () => {
    assert.deepEqual(parseScanOutput('{"run":"a"}\n'), { ok: true, value: { run: 'a' } });
  });

  it('marks a JSON null with "-", apart from output that is not JSON', () => {
    assert.deepEqual(parseScanOutput('null\n'), { ok: false, mark: '-' });
  });

  it('marks output that is not JSON with "?"', () => {
    assert.deepEqual(parseScanOutput('Error: out of memory'), { ok: false, mark: '?' });
  });
});
