/**
 * Cost assertions that do not depend on the speed of the machine.
 *
 * A limit in milliseconds fails on a loaded machine and passes a quadratic
 * path on a fast one. These helpers compare the cost of one input with the
 * cost of an input that is `GROWTH` times smaller. Linear work then costs
 * `GROWTH` times less and quadratic work costs `GROWTH` squared times less,
 * on every machine.
 */

import assert from 'node:assert/strict';

/** The size ratio between the two inputs of one comparison. */
const GROWTH = 32;

/**
 * The limit is halfway between two orders of growth. The expected order is
 * then a factor of about 5 below the limit, and the next order is the same
 * factor above it.
 */
const HALF_AN_ORDER = 0.5;

/**
 * One noisy run cannot fail a test: while the ratio is between the limit and
 * `CLEAR_FAILURE` times the limit, the cheapest of this many runs counts.
 */
const ATTEMPTS = 5;

/** Above this multiple of the limit, a second run cannot change the result. */
const CLEAR_FAILURE = 3;

/**
 * The clock cannot tell two costs below this value apart, so the comparison
 * treats them as equal. The quadratic paths that these tests guard cost
 * hundreds of milliseconds on the large input.
 */
const CLOCK_NOISE_MS = 1;

const MICROSECONDS_PER_MS = 1_000;

/**
 * CPU time that the process used for `work`, in milliseconds.
 *
 * The scheduler takes CPU time away from a process on a loaded machine. That
 * changes the wall clock and does not change the CPU time.
 */
async function cpuMs(work: () => unknown): Promise<number> {
  const before = process.cpuUsage();
  await work();
  const used = process.cpuUsage(before);
  return (used.user + used.system) / MICROSECONDS_PER_MS;
}

/**
 * How many times more the large input costs than the small input.
 *
 * The small input runs `GROWTH` times in one measurement. Each side then reads
 * the same volume, and the clock noise does not hide the short side.
 */
async function costRatio<Input>(
  small: Input,
  large: Input,
  read: (input: Input) => unknown,
  limit: number,
): Promise<number> {
  let cheapestLarge = Infinity;
  let cheapestSmall = Infinity;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    cheapestLarge = Math.min(cheapestLarge, await cpuMs(() => read(large)));
    if (cheapestLarge <= CLOCK_NOISE_MS) return 1;
    const batch = await cpuMs(async () => {
      for (let run = 0; run < GROWTH; run += 1) await read(small);
    });
    cheapestSmall = Math.min(cheapestSmall, Math.max(batch, CLOCK_NOISE_MS) / GROWTH);
    const ratio = cheapestLarge / cheapestSmall;
    if (ratio <= limit || ratio > limit * CLEAR_FAILURE) break;
  }
  return cheapestLarge / cheapestSmall;
}

/**
 * The order of a `scan()` of a jsdom document, measured at the sizes that the
 * tests use. jsdom walks the document for some lookups, so the cost grows a
 * little faster than the element count. The guarded faults are a full order
 * higher.
 */
export const JSDOM_SCAN_ORDER = 1.25;

/**
 * Assert that the cost of `read` grows no faster than `order` allows: 1 is
 * linear in the input size, 2 is quadratic.
 *
 * `inputOfSize` builds the input outside the measurement. `size` is the size
 * of the large input; the small input is `GROWTH` times smaller.
 */
export async function assertCostOrder<Input>(
  { order, what, size }: { readonly order: number; readonly what: string; readonly size: number },
  inputOfSize: (size: number) => Input,
  read: (input: Input) => unknown,
): Promise<void> {
  const limit = GROWTH ** (order + HALF_AN_ORDER);
  const small = inputOfSize(Math.max(1, Math.floor(size / GROWTH)));
  const large = inputOfSize(size);
  const ratio = await costRatio(small, large, read, limit);
  assert.ok(
    ratio <= limit,
    `${what}: an input ${GROWTH} times larger cost ${ratio.toFixed(0)} times more ` +
      `(the limit is ${limit.toFixed(0)}; order ${order} gives ${(GROWTH ** order).toFixed(0)} ` +
      `and order ${order + 1} gives ${(GROWTH ** (order + 1)).toFixed(0)})`,
  );
}

/** Assert that the cost of `read` grows no faster than linearly with its input. */
export async function assertLinearCost<Input>(
  what: string,
  size: number,
  inputOfSize: (size: number) => Input,
  read: (input: Input) => unknown,
): Promise<void> {
  await assertCostOrder({ order: 1, what, size }, inputOfSize, read);
}
