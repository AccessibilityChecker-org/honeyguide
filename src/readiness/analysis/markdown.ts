/** One link target on a line of Markdown. */
export interface LinkTarget {
  readonly target: string;
  /** False when no `)` follows on the line: the target then runs to the end of the line. */
  readonly closed: boolean;
}

/**
 * The target of each Markdown link on one line, from `](` to the next `)`. A scan with a regular
 * expression backtracks from each `](`. This scan is linear: each step starts after the `)` of the
 * step before it, and a target with no `)` is the last one.
 */
export function* linkTargets(line: string): Generator<LinkTarget> {
  for (let at = line.indexOf(']('); at !== -1;) {
    const start = at + 2;
    const close = line.indexOf(')', start);
    if (close === -1) {
      yield { target: line.slice(start), closed: false };
      return;
    }
    yield { target: line.slice(start, close), closed: true };
    at = line.indexOf('](', close + 1);
  }
}
