import { defineConfig } from 'vitest/config';

/**
 * A per-test ceiling, so a test that never settles fails instead of hanging.
 * The property tests stress the parser with large inputs and need more than
 * the Vitest default of five seconds.
 */
const TEST_TIMEOUT_MS = 120_000;

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/support/global-setup.ts'],
    testTimeout: TEST_TIMEOUT_MS,
    hookTimeout: TEST_TIMEOUT_MS,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/types/**'],
      reporter: ['text', ['text', { file: 'coverage.txt' }], 'html'],
    },
  },
});
