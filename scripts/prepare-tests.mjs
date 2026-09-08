// Copies test fixtures next to the compiled tests, so a test can read a fixture
// with a path relative to itself in both source and build layouts.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const from = join(repoRoot, 'test', 'fixtures');
const to = join(repoRoot, 'build', 'test', 'fixtures');

if (existsSync(from)) {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true });
}
