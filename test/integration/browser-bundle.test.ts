/**
 * The browser bundle, executed the way a page executes it.
 *
 * The bundle is loaded into a jsdom window as a real script, exactly as
 * `page.addScriptTag` would, and then driven through `window.Honeyguide`. That
 * is the whole point of shipping a bundle: the rules arrive as functions with
 * their helpers intact, so nothing has to be stringified and rebuilt.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'node:test';

import { JSDOM } from 'jsdom';

/**
 * Walk up to the package root. Tests run from `build/`, at a different depth
 * from their source, so a fixed number of `..` segments is wrong in one of the
 * two layouts.
 */
function packageRoot(): string {
  let current = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(current, 'package.json'))) return current;
    current = dirname(current);
  }
  throw new Error('could not locate the package root from the test file');
}

const BUNDLE_PATH = join(packageRoot(), 'dist', 'browser', 'honeyguide.js');

/** A fixture that makes every rule applicable, so every rule actually runs. */
const PAGE = `<!doctype html><html lang="en"><body>
  <div onclick="buy()">Add to cart</div>
  <button>Checkout</button>
  <a href="/x">click here</a>
  <button aria-haspopup="true">Menu</button>
  <form>
    <input name="email" type="email">
    <input name="first_name"><input name="last_name"><input name="address1">
  </form>
  <canvas width="400" height="300"></canvas>
  <li draggable="true">Drag me</li>
  <div class="g-recaptcha" data-sitekey="abc"></div>
  <main><h1>Shop</h1><p>${'Real server-rendered copy. '.repeat(60)}</p></main>
</body></html>`;

interface HoneyguideGlobal {
  VERSION: string;
  rules: { id: string }[];
  scan(root?: unknown): { violations: { id: string }[]; honeyguide: { worstAgentImpact: string } };
  scanSerializable(root?: unknown): {
    url: string;
    violations: { id: string; agentImpact: string; nodes: { target: string[] }[] }[];
    incomplete: { id: string }[];
    passes: string[];
    summary: { worstAgentImpact: string };
  };
  getRule(id: string): { id: string } | null;
  toAxePayload(): { rules: unknown[]; checks: { evaluate: unknown }[] };
}

describe('browser bundle', () => {
  let bundle: string;

  before(() => {
    assert.ok(
      existsSync(BUNDLE_PATH),
      'dist/browser/honeyguide.js is missing. Run `npm run build` before the tests.',
    );
    bundle = readFileSync(BUNDLE_PATH, 'utf8');
  });

  function loadInPage(html = PAGE): { window: JSDOM['window']; api: HoneyguideGlobal } {
    const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'https://shop.example/' });
    const script = dom.window.document.createElement('script');
    script.textContent = bundle;
    dom.window.document.head.appendChild(script);
    const api = (dom.window as unknown as { Honeyguide?: HoneyguideGlobal }).Honeyguide;
    assert.ok(api, 'the bundle did not define window.Honeyguide');
    return { window: dom.window, api };
  }

  it('defines a global when loaded as a script tag', () => {
    const { window, api } = loadInPage();
    try {
      assert.equal(typeof api.scan, 'function');
      assert.equal(api.rules.length, 8);
      assert.match(api.VERSION, /^\d+\.\d+\.\d+$/);
    } finally {
      window.close();
    }
  });

  it('finds the same barriers a Node-side scan finds', () => {
    const { window, api } = loadInPage();
    try {
      const results = api.scan(window.document);
      const ids = results.violations.map((finding) => finding.id);
      assert.ok(ids.includes('honeyguide-nonsemantic-control'), ids.join(', '));
      assert.ok(ids.includes('honeyguide-ambiguous-control-name'), ids.join(', '));
      assert.equal(results.honeyguide.worstAgentImpact, 'blocker');
    } finally {
      window.close();
    }
  });

  it('returns only structured-cloneable values from scanSerializable', () => {
    const { window, api } = loadInPage();
    try {
      const results = api.scanSerializable(window.document);
      // Whatever survives serialisation is what survives the page.evaluate
      // boundary. Compare the serialised form: the objects themselves belong to
      // the page's realm, so a structural comparison would trip on prototypes.
      const once = JSON.stringify(results);
      assert.equal(JSON.stringify(JSON.parse(once)), once, 'result is not a clean value tree');
      assert.doesNotMatch(once, /"\w+":undefined/);
      assert.doesNotThrow(() => structuredClone(JSON.parse(once)));
      assert.equal(results.url, 'https://shop.example/');
      assert.ok(results.violations[0]?.nodes[0]?.target.length);
      assert.equal(results.summary.worstAgentImpact, 'blocker');
    } finally {
      window.close();
    }
  });

  it('carries rule helpers with it, so no rule needs rebuilding in the page', () => {
    // A rule rebuilt from toString() loses its imported helpers and throws
    // ReferenceError. Running every rule against a fixture proves they did not.
    const { window, api } = loadInPage();
    try {
      const payload = api.toAxePayload();
      assert.equal(payload.checks.length, api.rules.length);
      for (const check of payload.checks) {
        assert.equal(typeof check.evaluate, 'function');
      }
      // A rule rebuilt from a string loses its helpers and throws, which the
      // engine records as inconclusive rather than a crash. So "it did not
      // throw" is not enough: every rule must appear in a real bucket.
      const results = api.scanSerializable(window.document);
      const executed = new Set([
        ...results.violations.map((finding) => finding.id),
        ...results.incomplete.map((finding) => finding.id),
        ...results.passes,
      ]);
      // Arrays built inside the page belong to that realm, and deepStrictEqual
      // compares prototypes, so copy into this realm before asserting.
      const missing = [...api.rules].map((rule) => rule.id).filter((id) => !executed.has(id));
      assert.deepEqual(missing, [], `rules that never produced a result: ${missing.join(', ')}`);
    } finally {
      window.close();
    }
  });

  it('looks rules up with or without the prefix', () => {
    const { window, api } = loadInPage();
    try {
      assert.equal(api.getRule('nonsemantic-control')?.id, 'honeyguide-nonsemantic-control');
      assert.equal(
        api.getRule('honeyguide-nonsemantic-control')?.id,
        'honeyguide-nonsemantic-control',
      );
      assert.equal(api.getRule('nope'), null);
    } finally {
      window.close();
    }
  });

  it('contains no Node-only references', () => {
    assert.doesNotMatch(bundle, /\brequire\s*\(/);
    assert.doesNotMatch(bundle, /['"]node:/);
    assert.doesNotMatch(bundle, /\bprocess\s*\./);
    // The readiness audit makes network requests and must never be bundled
    // into something injected into someone else's page.
    assert.doesNotMatch(bundle, /checkReadiness/);
  });
});

describe('the browser entry point as a module', () => {
  it('can be imported from the compiled package, and knows its version', async () => {
    // `VERSION` was a bundler `define` that only esbuild substituted, so the
    // TypeScript build emitted the bare identifier and `import "honeyguide/browser"`
    // threw at load: a published export that could not be imported.
    const entry = await import('../../src/browser.js');
    const { version } = JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as {
      version: string;
    };
    assert.equal(entry.VERSION, version);
  });
});
