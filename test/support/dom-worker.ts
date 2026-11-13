/**
 * The worker of `--dom` as the package ships it. The global setup builds it,
 * because a worker thread cannot load a TypeScript file of `src/`.
 */
export const BUILT_DOM_WORKER = new URL('../../dist/cli/dom-worker.js', import.meta.url);
