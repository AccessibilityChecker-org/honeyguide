/**
 * The public API: the subpaths of the package and the names that changed.
 *
 * After 1.0, a removed subpath or a renamed export needs a major version, so
 * an addition to this list is a decision and not a side effect.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'vitest';

import * as browser from '../../src/browser.js';
import * as root from '../../src/index.js';
import * as readiness from '../../src/readiness/index.js';
import { rules } from '../../src/registry.js';

const RULES_DIR = new URL('../../src/rules/', import.meta.url);

describe('public API', () => {
  it('has only the agreed subpaths', () => {
    const { exports } = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { exports: Record<string, unknown> };
    assert.deepEqual(Object.keys(exports).sort(), [
      '.',
      './axe',
      './browser',
      './browser-bundle',
      './package.json',
      './readiness',
      './rules',
    ]);
  });

  it('names the DOM scan `scanDom` in the Node and the browser entry point', () => {
    assert.equal(typeof root.scanDom, 'function');
    assert.equal(typeof browser.scanDom, 'function');
    assert.equal('scan' in root, false);
    assert.equal('scan' in browser, false);
  });

  it('names the site normaliser `normaliseSite`', () => {
    assert.equal(readiness.normaliseSite('example.com'), 'https://example.com');
    assert.equal('normalizeSite' in readiness, false);
  });

  it('has no `enabled` and no `options` field on a rule', () => {
    for (const rule of rules) {
      assert.equal('enabled' in rule, false, rule.id);
      assert.equal('options' in rule, false, rule.id);
    }
  });

  it('registers each rule that a file in rules/ exports, and no file has a default export', async () => {
    const files = readdirSync(RULES_DIR).filter((name) => name.endsWith('.ts'));
    const exported = new Set<unknown>();
    for (const file of files) {
      const module = (await import(new URL(file, RULES_DIR).href)) as Record<string, unknown>;
      assert.equal('default' in module, false, `${file} has a default export`);
      const id = `honeyguide-${file.replace(/\.ts$/, '')}`;
      const rule = Object.values(module).find(
        (value) => (value as { id?: unknown } | null)?.id === id,
      );
      assert.ok(rule, `${file} exports no rule with the id ${id}`);
      exported.add(rule);
    }
    assert.deepEqual(new Set(rules), exported);
  });
});
