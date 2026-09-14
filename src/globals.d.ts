/**
 * Build-time constants substituted by the bundler.
 *
 * Declared rather than read from package.json at runtime, because the browser
 * bundle has no filesystem and must not carry a JSON import just to know its
 * own version.
 */
declare const __HONEYGUIDE_VERSION__: string;
