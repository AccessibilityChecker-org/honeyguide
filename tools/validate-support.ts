import path from 'node:path';

/** Where the corpus of agent runs lives when the command line gives no directory. */
const DEFAULT_RELATIVE_DIR = '../agent-accessibility/study/checkout-agent/output';

/**
 * Resolve the directory of captured agent runs that the validation reads.
 * An empty argument (`npm run validate -- ''`) also selects the default
 * corpus, so it never scans the current directory by accident.
 */
export const agentOutputDir = (arg: string | undefined, repoRoot: string): string => {
  if (arg === undefined || arg === '') return path.resolve(repoRoot, DEFAULT_RELATIVE_DIR);
  return arg;
};

/** A count per key, for example the number of nodes per rule id. */
export type Counts = Record<string, number>;

/** Add `amount` to the count of `key`. */
export const add = (counts: Counts, key: string, amount = 1): void => {
  counts[key] = (counts[key] ?? 0) + amount;
};

/** The progress mark for a child that printed JSON `null`: no result for that run. */
const EMPTY_MARK = '-';
/** The progress mark for a child whose output is not JSON. */
const UNPARSABLE_MARK = '?';

/** What the child printed for one run: a result, or the progress mark for no result. */
export type ScanOutput<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly mark: typeof EMPTY_MARK | typeof UNPARSABLE_MARK };

/**
 * Parse the JSON line that scan-one-run prints. A JSON `null` and output that
 * is not JSON get different progress marks, so a reader can tell them apart.
 */
export const parseScanOutput = <T>(out: string): ScanOutput<T> => {
  let value: T | null;
  try {
    value = JSON.parse(out) as T | null;
  } catch {
    return { ok: false, mark: UNPARSABLE_MARK };
  }
  if (value === null) return { ok: false, mark: EMPTY_MARK };
  return { ok: true, value };
};
