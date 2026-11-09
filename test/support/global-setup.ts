/**
 * Prepare the inputs that the tests read but that are not source files.
 *
 * `src/version.ts` comes from package.json, and the browser bundle test loads
 * `dist/browser/honeyguide.js`. Vitest runs this once before the first test,
 * so `npm test` works from a fresh clone without a separate build step.
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPTS = ['sync-version.mjs', 'build-browser.mjs'];

const runScript = (name: string): void => {
  const path = fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url));
  execFileSync(process.execPath, [path], { stdio: 'inherit' });
};

export const setup = (): void => {
  for (const name of SCRIPTS) runScript(name);
};
