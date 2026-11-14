/** The markup that hides an element. No imports, so the browser bundle needs no parse5 for it. */

/** `<html>` and `<body>` are never hidden: sites use `display: none` on them against flicker. */
export const NEVER_HIDDEN_ROOTS: ReadonlySet<string> = new Set(['html', 'body']);

/** An inline `display: none` or `visibility: hidden` declaration. */
export const INLINE_HIDDEN =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|!|$)/i;
