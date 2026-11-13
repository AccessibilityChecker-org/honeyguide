/**
 * Prepare the inputs that the tests read but that are not source files.
 *
 * `src/version.ts` comes from package.json, the browser bundle test loads
 * `dist/browser/honeyguide.js`, and the CLI tests start the child process of
 * `--dom` from `dist/cli/dom-child.js`. Vitest runs this once before the first test,
 * so `npm test` works from a fresh clone without a separate build step. In
 * watch mode it runs again before each rerun, so the bundle test never reads
 * a bundle that is older than the source.
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { TestProject } from 'vitest/node';

const ROOT = new URL('../../', import.meta.url);

const run = (file: string, ...args: string[]): void => {
  execFileSync(process.execPath, [fileURLToPath(new URL(file, ROOT)), ...args], {
    cwd: fileURLToPath(ROOT),
    stdio: 'inherit',
  });
};

const prepare = (): void => {
  run('scripts/sync-version.mjs');
  run('node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json');
  run('scripts/build-browser.mjs');
};

export const setup = (project: TestProject): void => {
  prepare();
  project.onTestsRerun(prepare);
};
