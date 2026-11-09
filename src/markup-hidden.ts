/**
 * What hides an element in markup, shared by the DOM engine (`dom-utils.ts`)
 * and the parse5 document tree (`html/document.ts`).
 *
 * The two used to carry their own copies, and the copies drifted: the DOM
 * engine's filter arrived without the `html` / `body` exemption below. This
 * module imports nothing, so the browser bundle can use it without parse5.
 */

/**
 * `<html>` and `<body>` are never themselves hidden, whatever their style says.
 *
 * `<body style="display:none">` and `<html style="display:none">` are the
 * anti-flicker pattern that a site's own JavaScript removes on load. Treating
 * them as hidden zeroed the whole page's text and reported a perfectly
 * server-rendered page as blank. Without the exemption in the DOM engine,
 * every element-level rule went inapplicable on such pages, which reads as
 * "no controls", not "the scan saw nothing".
 */
export const NEVER_HIDDEN_ROOTS: ReadonlySet<string> = new Set(['html', 'body']);

/** An inline `display: none` or `visibility: hidden` declaration. */
export const INLINE_HIDDEN =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|!|$)/i;
