import { configDefaults, defineConfig } from 'vitest/config';

/**
 * A per-test ceiling, so a test that never settles fails instead of hanging.
 * The property tests stress the parser with large inputs and need more than
 * the Vitest default of five seconds.
 */
const TEST_TIMEOUT_MS = 120_000;

/**
 * A text reporter width of 0 turns off truncation. The CI run summary shows
 * this file, and there full file names and line ranges are more useful.
 */
const NO_COLUMN_LIMIT = 0;

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    globalSetup: ['test/support/global-setup.ts'],
    testTimeout: TEST_TIMEOUT_MS,
    hookTimeout: TEST_TIMEOUT_MS,
    // The browser bundle test reads `dist/` from disk, so Vitest cannot see
    // that it depends on `src/`. In watch mode, a change in `src/` reruns all
    // tests, and the global setup rebuilds the bundle before each rerun.
    forceRerunTriggers: [...configDefaults.forceRerunTriggers, 'src/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/types/**', 'src/**/*.test.ts', 'src/**/fixtures.ts'],
      reporter: ['text', ['text', { file: 'coverage.txt', maxCols: NO_COLUMN_LIMIT }], 'html'],
    },
  },
});
