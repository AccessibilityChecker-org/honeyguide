/** The named limits that two or more modules of the readiness scan use. */

/** The default wall-clock limit of one scan. */
export const DEFAULT_DEADLINE_MS = 60_000;

/** The body bytes of a protocol probe: sufficient to tell JSON from HTML. */
export const PROTOCOL_PROBE_BYTES = 256 * 1024;

/**
 * The least text of a page with content of its own. A shared menu makes all pages look alike, and
 * a real contact page has a few hundred characters of address, hours and email.
 */
export const CONTENT_PAGE_MIN_CHARS = 200;
