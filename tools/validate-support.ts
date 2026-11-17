/** A count per key, for example the number of nodes per rule id. */
export type Counts = Record<string, number>;

/** Add `amount` to the count of `key`. */
export const add = (counts: Counts, key: string, amount = 1): void => {
  counts[key] = (counts[key] ?? 0) + amount;
};
