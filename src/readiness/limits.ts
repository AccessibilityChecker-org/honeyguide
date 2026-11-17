/** The named limits of the readiness scan. */

/** The default byte cap of one response: 2 MiB. */
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** The default timeout of one request. */
export const DEFAULT_TIMEOUT_MS = 12_000;

/** The default wall-clock limit of one scan. */
export const DEFAULT_DEADLINE_MS = 60_000;

/** The lowest score of each tier above `not-ready`, from Honeyguide's own calibration. */
export const TIER_MINIMUM_SCORE = { 'agent-ready': 85, operable: 65, struggling: 40 } as const;

/** The body bytes of a protocol probe: sufficient to tell JSON from HTML. */
export const PROTOCOL_PROBE_BYTES = 256 * 1024;

/** The characters of a `tools` array in which the scan looks for the closing bracket. */
export const MAX_TOOLS_ARRAY_CHARS = 1_000_000;

/** The characters of the main text that tell one page from another, and are cheap to compare. */
export const PAGE_TEXT_SAMPLE_CHARS = 2000;
