/**
 * Prepare the inputs that the tests read but that are not source files.
 *
 * `src/version.ts` comes from package.json, and the browser bundle test loads
 * `dist/browser/honeyguide.js`. Vitest runs this once before the first test,
 * so `npm test` works from a fresh clone without a separate build step. In
 * watch mode it runs again before each rerun, so the bundle test never reads
 * a bundle that is older than the source.
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { TestProject } from 'vitest/node';

const SCRIPTS = ['sync-version.mjs', 'build-browser.mjs'];

const runScript = (name: string): void => {
  const path = fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url));
  execFileSync(process.execPath, [path], { stdio: 'inherit' });
};

const prepare = (): void => {
  for (const name of SCRIPTS) runScript(name);
};

export const setup = (project: TestProject): void => {
  prepare();
  project.onTestsRerun(prepare);
};
