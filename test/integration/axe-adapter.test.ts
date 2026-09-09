/**
 * The optional axe-core adapter, against a real axe instance under jsdom.
 *
 * axe needs its globals and an Element context, so this test sets them up and
 * puts them back afterwards.
 */

import assert from 'node:assert/strict';
import axe from 'axe-core';
import { JSDOM } from 'jsdom';
import { describe, it } from 'node:test';

import { InvalidArgumentError } from '../../src/errors.js';
import { configure, run, toAxePayload } from '../../src/adapters/axe.js';

interface GlobalOverrides {
  window: unknown;
  document: unknown;
  Node: unknown;
  getComputedStyle: unknown;
}

function installGlobals(dom: JSDOM): GlobalOverrides {
  const scope = globalThis as unknown as GlobalOverrides;
  const previous: GlobalOverrides = {
    window: scope.window,
    document: scope.document,
    Node: scope.Node,
    getComputedStyle: scope.getComputedStyle,
  };
  scope.window = dom.window;
  scope.document = dom.window.document;
  scope.Node = dom.window.Node;
  scope.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  return previous;
}

function restoreGlobals(previous: GlobalOverrides): void {
  Object.assign(globalThis, previous);
}

describe('axe adapter', () => {
  it('registers the rules on a real axe instance and reports the same finding', async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div onclick="buy()">Add to cart</div><button>Checkout</button></body></html>',
    );
    const previous = installGlobals(dom);
    try {
      const results = await run(axe, dom.window.document.documentElement);
      const ids = results.violations.map((finding) => finding.id);
      assert.ok(ids.includes('honeyguide-nonsemantic-control'));
      assert.equal(results.honeyguide.worstAgentImpact, 'blocker');
    } finally {
      restoreGlobals(previous);
      dom.window.close();
    }
  });

  it('produces a payload with one check per rule', () => {
    const payload = toAxePayload();
    assert.equal(payload.rules.length, payload.checks.length);
    assert.ok(payload.rules.length >= 8);
  });

  it('rejects anything that is not an axe instance, by name', () => {
    for (const value of [undefined, null, {}, 'axe', 42]) {
      assert.throws(() => configure(value), InvalidArgumentError);
    }
    assert.throws(() => configure({}), /no configure\(\)\/run\(\)/);
  });
});
