/**
 * What hides an element in markup, for the DOM engine and the parse5 document
 * tree. This module imports nothing, so the browser bundle can use it without
 * parse5.
 */

/**
 * `<html>` and `<body>` are never themselves hidden, whatever their style says.
 * `display: none` on them is the anti-flicker pattern that a site's own
 * JavaScript removes on load.
 */
export const NEVER_HIDDEN_ROOTS: ReadonlySet<string> = new Set(['html', 'body']);

/** An inline `display: none` or `visibility: hidden` declaration. */
export const INLINE_HIDDEN =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|!|$)/i;
