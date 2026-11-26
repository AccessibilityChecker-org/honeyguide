/**
 * Differential tests: prove that a replacement behaves exactly as the code that it replaces.
 *
 * A faster algorithm that is checked only for speed can change the output: a tokenizer that
 * searches a lower-case copy gives other tokens after a Turkish `İ`. So a change that must keep the
 * behaviour keeps the earlier implementation as a reference, and asserts that the two agree over a
 * corpus that includes the difficult cases.
 */

import assert from 'node:assert/strict';

export interface DifferentialOptions<TInput, TOutput> {
  /** What the pair is being asked to agree about, for the failure message. */
  readonly what: string;
  readonly inputs: Iterable<TInput>;
  readonly before: (input: TInput) => TOutput;
  readonly after: (input: TInput) => TOutput;
  /** How to render an output for comparison. Defaults to stable JSON. */
  readonly compare?: (output: TOutput) => string;
  /** How to render an input in a failure message. Defaults to a short preview. */
  readonly describe?: (input: TInput) => string;
}

function preview(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const shown = text ?? String(value);
  return shown.length > 120 ? `${shown.slice(0, 120)}…` : shown;
}

/** Assert two implementations agree on every input. Reports the first divergence. */
export function assertSameBehaviour<TInput, TOutput>(
  options: DifferentialOptions<TInput, TOutput>,
): number {
  const render =
    options.compare ?? ((output: TOutput): string => JSON.stringify(output) ?? 'undefined');
  const describe = options.describe ?? preview;

  // A differential test whose two sides are the same code asserts `f(x) === f(x)` and cannot fail.
  //
  // This check finds only the literal case: a wrapper defeats it (`(x) => f(x)` against `(y) =>
  // f(y)`). A differential case is proven only when a change of the function under test makes it
  // fail, and when at least one side is production code.
  assert.notEqual(
    options.before,
    options.after,
    `${options.what}: before and after are the same function, so nothing is compared`,
  );
  assert.notEqual(
    String(options.before),
    String(options.after),
    `${options.what}: before and after have identical source, so nothing is compared`,
  );

  let checked = 0;

  for (const input of options.inputs) {
    const expected = render(options.before(input));
    const actual = render(options.after(input));
    assert.equal(
      actual,
      expected,
      `${options.what} diverged on ${describe(input)}\n  before: ${preview(expected)}\n  after:  ${preview(actual)}`,
    );
    checked += 1;
  }

  assert.ok(checked > 0, `${options.what}: no inputs were compared`);
  return checked;
}

/**
 * Characters that make offset arithmetic go wrong, and the reason each is here.
 *
 * Anything that searches a transformed copy of a string and then indexes the
 * original has to survive all of these.
 */
export const AWKWARD_CHARACTERS: readonly { readonly char: string; readonly why: string }[] = [
  { char: 'İ', why: 'lowercases to two UTF-16 units (Turkish dotted capital I)' },
  { char: 'K', why: 'KELVIN SIGN lowercases to ASCII k' },
  { char: 'ß', why: 'uppercases to two characters (German sharp s)' },
  { char: '😀', why: 'astral: two UTF-16 units, one code point' },
  { char: '́', why: 'combining mark' },
  { char: '﻿', why: 'byte order mark' },
  { char: ' ', why: 'non-breaking space: whitespace to some APIs, not others' },
];
