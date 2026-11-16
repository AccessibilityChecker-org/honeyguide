/**
 * The progress line of the CLI: the current step of the scan, on a terminal.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it, vi } from 'vitest';

import { main } from '../../src/cli/main.js';
import { CHECKS } from '../../src/readiness/index.js';
import { CLI_ROUTES, CLI_SCAN_ARGS, runCli } from '../support/cli.js';
import { BUILT_DOM_CHILD } from '../support/dom-child.js';
import { fixedProbePaths, routedFetch } from '../support/readiness.js';

/** Runs the command with a terminal for the progress line, and returns what the line showed. */
async function progressOf(
  argv: readonly string[],
  routes?: Parameters<typeof runCli>[1],
): Promise<{ run: Awaited<ReturnType<typeof runCli>>; written: string[] }> {
  const written: string[] = [];
  const run = await runCli(argv, routes, { progress: { write: (text) => written.push(text) } });
  return { run, written };
}

const ERASE_LINE = '\r\u001b[2K';

describe('CLI: the progress line', () => {
  it('shows the homepage, the site files and then each check by name', async () => {
    const { run, written } = await progressOf(CLI_SCAN_ARGS);
    assert.equal(run.code, 0, run.err.join('\n'));
    const steps = written.filter((text) => text !== ERASE_LINE);
    assert.deepEqual(steps, [
      `${ERASE_LINE}  reading the homepage`,
      `${ERASE_LINE}  reading the files of the site`,
      ...CHECKS.map(
        (check, index) => `${ERASE_LINE}  check ${index + 1}/${CHECKS.length}: ${check.name}`,
      ),
    ]);
  });

  it('erases the line before the report, and writes no line end', async () => {
    const { written } = await progressOf(CLI_SCAN_ARGS);
    assert.equal(written.at(-1), ERASE_LINE);
    assert.ok(written.every((text) => !text.includes('\n')));
  });

  it('leaves stdout and stderr as they are without the line', async () => {
    const plain = await runCli(CLI_SCAN_ARGS);
    const { run } = await progressOf(CLI_SCAN_ARGS);
    const stable = (lines: readonly string[]): string[] =>
      lines.map((line) => fixedProbePaths(line).replace(/requests in [\d.]+s/, 'requests'));
    assert.deepEqual(stable(run.out), stable(plain.out));
    assert.deepEqual(run.err, plain.err);
  });

  it('shows the line also with --json, and stdout stays one document', async () => {
    const { run, written } = await progressOf([...CLI_SCAN_ARGS, '--json']);
    assert.ok(written.length > CHECKS.length);
    assert.equal(run.out.length, 1);
    assert.equal(typeof (JSON.parse(run.out[0] ?? '') as { score: unknown }).score, 'number');
  });

  it('erases the line before the error of a scan that fails', async () => {
    const { run, written } = await progressOf(CLI_SCAN_ARGS, {
      '/': { status: 403, chunks: ['Forbidden'] },
    });
    assert.equal(run.code, 21);
    assert.deepEqual(written, [`${ERASE_LINE}  reading the homepage`, ERASE_LINE]);
  });

  it('shows the MCP session of --probe as a step, before the checks', async () => {
    const { written } = await progressOf([...CLI_SCAN_ARGS, '--probe']);
    const steps = written.filter((text) => text !== ERASE_LINE);
    assert.equal(steps[2], `${ERASE_LINE}  opening the MCP session`);
    assert.match(steps[3] ?? '', /check 1\//);
  });

  it('shows the DOM phase as a step, and erases the line before a line that jsdom prints', async () => {
    const standIn = new URL('../support/jsdom-stand-in.mjs', import.meta.url);
    standIn.search = 'stderr=a note of jsdom&exit=3';
    // The writes to the terminal and the lines on stderr, in the order of time.
    const terminal: string[] = [];
    await main([...CLI_SCAN_ARGS, '--dom'], {
      output: { log: () => undefined, error: (message) => terminal.push(`${message}\n`) },
      colour: false,
      fetch: routedFetch(CLI_ROUTES).fetch,
      domChild: { url: BUILT_DOM_CHILD, jsdom: standIn.href },
      progress: { write: (text) => terminal.push(text) },
    });
    const step = terminal.indexOf(`${ERASE_LINE}  running the DOM rules`);
    assert.ok(step > 0, terminal.join('|'));
    assert.deepEqual(terminal.slice(step + 1), [ERASE_LINE, 'a note of jsdom\n', ERASE_LINE]);
  });
});

describe('CLI: the progress line by default', () => {
  const isTty = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');

  afterEach(() => {
    vi.restoreAllMocks();
    if (isTty === undefined) Reflect.deleteProperty(process.stderr, 'isTTY');
    else Object.defineProperty(process.stderr, 'isTTY', isTty);
  });

  /** What a run with no `progress` dependency writes to the stderr of the process. */
  async function stderrWrites(isTerminal: boolean): Promise<string[]> {
    const writes: string[] = [];
    Object.defineProperty(process.stderr, 'isTTY', { value: isTerminal, configurable: true });
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      writes.push(String(text));
      return true;
    });
    const run = await runCli(CLI_SCAN_ARGS);
    assert.equal(run.code, 0, run.err.join('\n'));
    return writes;
  }

  it('goes to stderr when stderr is a terminal', async () => {
    const writes = await stderrWrites(true);
    assert.equal(writes[0], `${ERASE_LINE}  reading the homepage`);
    assert.equal(writes.at(-1), ERASE_LINE);
  });

  it('is off when stderr is a pipe or a file', async () => {
    assert.deepEqual(await stderrWrites(false), []);
  });
});
