/**
 * CLI argument parsing and the CI gate.
 *
 * The gate suite is a contract test: a report the tool itself labels
 * `operable` must not fail `--fail-on=struggling`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { describeGate, gateFails, parseArgs, parseGate } from '../../src/cli/args.js';
import { honeyguideError } from '../support/errors.js';

describe('CLI: argument parsing', () => {
  it('parses a plain invocation', () => {
    const args = parseArgs(['example.com']);
    assert.equal(args.target, 'example.com');
    assert.equal(args.json, false);
    assert.equal(args.uaProbes, true);
    assert.equal(args.styleSheets, true);
    assert.deepEqual(args.gate, { kind: 'tier', tier: 'not-ready' });
  });

  it('parses flags and values', () => {
    const args = parseArgs([
      'example.com',
      '--json',
      '--probe',
      '--probe-error-contract',
      '--no-ua-probes',
      '--no-style-sheets',
      '--timeout=5000',
      '--fail-on=65',
    ]);
    assert.equal(args.json, true);
    assert.equal(args.probe, true);
    assert.equal(args.probeCallUnknownTool, true);
    assert.equal(args.uaProbes, false);
    assert.equal(args.styleSheets, false);
    assert.equal(args.timeoutMs, 5000);
    assert.deepEqual(args.gate, { kind: 'score', minimum: 65 });
  });

  it('rejects an unknown flag instead of ignoring it', () => {
    assert.throws(() => parseArgs(['example.com', '--jsno']), honeyguideError('INVALID_ARGUMENT'));
  });

  it('rejects a value on a boolean flag', () => {
    assert.throws(
      () => parseArgs(['example.com', '--json=yes']),
      honeyguideError('INVALID_ARGUMENT'),
    );
  });

  it('rejects a value flag with no value', () => {
    assert.throws(
      () => parseArgs(['example.com', '--fail-on']),
      honeyguideError('INVALID_ARGUMENT'),
    );
  });

  it('rejects more than one target', () => {
    assert.throws(() => parseArgs(['a.com', 'b.com']), honeyguideError('INVALID_ARGUMENT'));
  });

  it('rejects no target at all', () => {
    assert.throws(() => parseArgs(['--json']), honeyguideError('INVALID_ARGUMENT'));
  });

  it('rejects a nonsense timeout', () => {
    assert.throws(() => parseArgs(['a.com', '--timeout=abc']), honeyguideError('INVALID_ARGUMENT'));
  });
});

describe('CLI: --fail-on parsing', () => {
  it('accepts a tier name', () => {
    assert.deepEqual(parseGate('struggling'), { kind: 'tier', tier: 'struggling' });
  });

  it('accepts a numeric threshold', () => {
    assert.deepEqual(parseGate('80'), { kind: 'score', minimum: 80 });
  });

  it('rejects a score outside 0 to 100', () => {
    assert.throws(() => parseGate('120'), honeyguideError('INVALID_ARGUMENT'));
    assert.throws(() => parseGate('-5'), honeyguideError('INVALID_ARGUMENT'));
  });

  it('rejects an unknown tier', () => {
    assert.throws(() => parseGate('mediocre'), honeyguideError('INVALID_ARGUMENT'));
  });

  it('explains why agent-ready is not a usable gate', () => {
    assert.throws(() => parseGate('agent-ready'), honeyguideError('INVALID_ARGUMENT'));
  });
});

describe('CLI: the gate honours the tier the report actually reports', () => {
  // The readable floor lifts a low-scoring but readable site to `operable`.
  // A gate that converted the tier back into a score threshold would fail the
  // build on a report it had just called operable.
  const flooredReport = { score: 42.1, tier: 'operable' } as const;

  it('passes a floored operable report under --fail-on=struggling', () => {
    assert.equal(gateFails(flooredReport, parseGate('struggling')), false);
  });

  it('passes a floored operable report under --fail-on=not-ready', () => {
    assert.equal(gateFails(flooredReport, parseGate('not-ready')), false);
  });

  it('fails a genuinely struggling report under --fail-on=struggling', () => {
    assert.equal(gateFails({ score: 42.1, tier: 'struggling' }, parseGate('struggling')), true);
  });

  it('fails a not-ready report under the default gate', () => {
    assert.equal(gateFails({ score: 12, tier: 'not-ready' }, parseGate(undefined)), true);
  });

  it('passes an operable report under the default gate', () => {
    assert.equal(gateFails({ score: 70, tier: 'operable' }, parseGate(undefined)), false);
  });

  it('keeps score semantics for numeric thresholds', () => {
    assert.equal(gateFails(flooredReport, parseGate('65')), true);
    assert.equal(gateFails({ score: 90, tier: 'agent-ready' }, parseGate('65')), false);
  });

  it('describes what it gated on', () => {
    assert.equal(describeGate(parseGate('65')), 'score below 65');
    assert.equal(describeGate(parseGate('struggling')), 'tier struggling or worse');
  });
});
