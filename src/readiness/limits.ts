/** The limits of the readiness scan that more than one module uses. */

/** The default byte cap of one response: 2 MiB. */
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** The lowest score of each tier above `not-ready`. The thresholds are Honeyguide's own calibration. */
export const TIER_MINIMUM_SCORE = { 'agent-ready': 85, operable: 65, struggling: 40 } as const;

/** The body bytes of a protocol probe: sufficient to tell JSON from HTML. */
export const PROTOCOL_PROBE_BYTES = 256 * 1024;

/** The characters after the opening bracket of a `tools` array in which the scan looks for its end. */
export const MAX_TOOLS_ARRAY_CHARS = 1_000_000;

/** The characters of the main text that tell one page from another. */
export const PAGE_TEXT_SAMPLE_CHARS = 2000;
