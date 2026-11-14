/**
 * The child process of `--dom` as the package ships it. The global setup
 * builds it, because Node cannot start a TypeScript file of `src/` that
 * imports `.js` names.
 */
export const BUILT_DOM_CHILD = new URL('../../dist/cli/dom-child.js', import.meta.url);
