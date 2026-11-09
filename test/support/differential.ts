/**
 * Differential testing: prove a replacement behaves exactly like what it replaced.
 *
 * Every regression this suite has shipped came from the same move — swapping an
 * algorithm for a faster one and then verifying only the symptom that prompted
 * the swap. A quadratic tokenizer was replaced and timed at 62ms; nobody
 * checked that it produced the SAME TOKENS, so a Turkish `İ` desynchronised
 * every offset after it and JSON-LD stopped parsing. Twice more after that, in
 * the same shape.
 *
 * So: when a change is meant to preserve behaviour, keep the old
 * implementation, assert the two agree over a corpus wide enough to include
 * the awkward cases, and only then delete it.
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

  // A differential test whose two sides are the same code asserts `f(x) ===
  // f(x)` and cannot fail. One shipped, over five hundred inputs, in the file
  // whose own docstring warns that a mandated mechanism wired to nothing is
  // worth less than no mechanism.
  //
  // This catches the literal shape and nothing more: any wrapper defeats it
  // (`(x) => f(x)` against `(y) => f(y)`), and no amount of source inspection
  // fixes that. What actually establishes a differential case is MUTATION —
  // change the function under test and watch the case fail — which is why the
  // protocol requires it for every property test, and why at least one side of the
  // pair has to reach production code rather than a second reimplementation.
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

/**
 * The same text with an awkward character inserted at every interesting offset.
 *
 * Used to check that a parser's output is invariant apart from the inserted
 * character itself: an offset bug shows up as a shifted or truncated result.
 */
export function withAwkwardCharacters(template: string, marker = '@'): string[] {
  const positions = [...template.matchAll(new RegExp(marker, 'g'))].map(
    (match) => match.index ?? 0,
  );
  const variants: string[] = [template.replaceAll(marker, '')];
  for (const { char } of AWKWARD_CHARACTERS) {
    variants.push(template.replaceAll(marker, char));
    for (const position of positions) {
      const once = template.split('');
      for (const other of positions) once[other] = other === position ? char : '';
      variants.push(once.join(''));
    }
  }
  return variants;
}
