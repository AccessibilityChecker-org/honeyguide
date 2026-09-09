// Flat ESLint config.
//
// The rules below are deliberately opinionated about READABILITY, not only
// correctness. Code is read far more often than it is written, and an
// accessibility tool that is itself unreadable has a credibility problem. So
// single-letter identifiers, functions past a complexity budget and several
// statements on a line are build failures rather than matters of taste.
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// `import.meta.dirname` needs Node 20.11; this works everywhere Honeyguide does.
const repoRoot = dirname(fileURLToPath(import.meta.url));

/** Names too short to mean anything are banned outright. */
const READABILITY_RULES = {
  // `r`, `h` and `v` are not names; `response`, `headers` and `value` are.
  // `_` stays legal for a deliberate discard.
  'id-length': ['error', { min: 2, exceptions: ['_'], properties: 'never' }],
  camelcase: ['error', { properties: 'never' }],
  complexity: ['error', { max: 12 }],
  'max-depth': ['error', 4],
  'max-params': ['error', 4],
  'max-lines-per-function': ['error', { max: 80, skipBlankLines: true, skipComments: true }],
  'max-nested-callbacks': ['error', 3],
  'max-statements-per-line': ['error', { max: 1 }],
  'no-nested-ternary': 'off',
  'no-lonely-if': 'error',
  'prefer-const': 'error',
  eqeqeq: ['error', 'always', { null: 'ignore' }],
  curly: ['error', 'multi-line'],
  'no-else-return': ['error', { allowElseIf: false }],
};

const SCRIPT_GLOBALS = {
  console: 'readonly',
  process: 'readonly',
  fetch: 'readonly',
  URL: 'readonly',
  AbortSignal: 'readonly',
  AbortController: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  // Snippets that run inside a page (the Playwright example) reference these.
  document: 'readonly',
  window: 'readonly',
};

export default tseslint.config(
  { ignores: ['dist/**', 'build/**', 'node_modules/**', 'docs/**', 'validation/**'] },
  {
    files: ['**/*.ts'],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.strictTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: repoRoot },
    },
    rules: {
      ...READABILITY_RULES,
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unnecessary-condition': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        { allowNumber: true, allowBoolean: true },
      ],
    },
  },
  {
    // TypeScript's DOM library is optimistic about nullability: `document.body`
    // is declared non-null but is genuinely null for a document with no body,
    // and `getAttribute` results are narrowed further than the runtime
    // guarantees. These modules run against documents Honeyguide did not build,
    // in jsdom and in real browsers, so the runtime guards stay.
    files: ['src/dom-utils.ts', 'src/rules/**/*.ts'],
    rules: { '@typescript-eslint/no-unnecessary-condition': 'off' },
  },
  {
    // The CLI's job is writing to stdout, and its renderer is a sequence of
    // prints rather than branching logic.
    files: ['src/cli/**/*.ts'],
    rules: { 'no-console': 'off', 'max-lines-per-function': 'off' },
  },
  {
    // Tests name fixtures freely and run long table-driven bodies.
    files: ['test/**/*.ts'],
    rules: {
      // node:test's describe/it return promises that the runner owns.
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/require-await': 'off',
      'max-lines-per-function': 'off',
      'max-nested-callbacks': 'off',
      'max-statements-per-line': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/switch-exhaustiveness-check': 'off',
      complexity: 'off',
    },
  },
  {
    // Examples, the bin shim and the maintenance scripts stay plain JavaScript:
    // they are read by users copying a snippet, not compiled into the package.
    files: ['**/*.js', '**/*.mjs'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: SCRIPT_GLOBALS,
    },
    rules: { 'no-console': 'off' },
  },
);
