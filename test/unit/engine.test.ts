/**
 * The scanning engine itself: registry integrity, the enriched summary, and
 * the validation of what callers hand it.
 */

import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { describe, it } from 'node:test';

import { InvalidArgumentError } from '../../src/errors.js';
import { getRule, meta, rules, scan } from '../../src/index.js';
import { impactRank, worstImpact } from '../../src/severity.js';
import { scanHtml, violated, violatingNodes } from '../support/dom.js';

describe('rule registry', () => {
  it('exposes every rule with complete metadata', () => {
    assert.equal(rules.length, 8);
    for (const entry of meta) {
      assert.ok(entry.id.startsWith('honeyguide-'), `${entry.id} must be namespaced`);
      assert.ok(entry.rationale !== '' && entry.remediation !== '', `${entry.id} needs both`);
      assert.ok(entry.agentImpact, `${entry.id} needs an agent impact`);
      assert.ok(
        entry.help !== '' && entry.description !== '',
        `${entry.id} needs help and description`,
      );
      assert.match(entry.helpUrl, /^https:\/\//);
    }
  });

  it('looks a rule up with or without the prefix', () => {
    assert.equal(getRule('nonsemantic-control')?.id, 'honeyguide-nonsemantic-control');
    assert.equal(getRule('honeyguide-nonsemantic-control')?.id, 'honeyguide-nonsemantic-control');
    assert.equal(getRule('no-such-rule'), null);
    assert.equal(getRule(42 as unknown as string), null);
  });
});

describe('scan results', () => {
  it('flags the div-button and leaves the real button alone', () => {
    const results = scanHtml(`
      <div onclick="addToCart()">Add to cart</div>
      <button onclick="ok()">Checkout</button>
    `);
    assert.ok(violated(results, 'nonsemantic-control'));
    assert.equal(violatingNodes(results, 'nonsemantic-control').length, 1);
  });

  it('summarises by agent impact', () => {
    const results = scanHtml('<div onclick="x()">Buy</div>');
    assert.equal(results.honeyguide.worstAgentImpact, 'blocker');
    assert.ok(results.honeyguide.byAgentImpact.blocker >= 1);
    assert.equal(results.honeyguide.violationCount, results.violations.length);
  });

  it('ranks impacts consistently', () => {
    assert.ok(impactRank('blocker') > impactRank('serious'));
    assert.ok(impactRank('serious') > impactRank('advisory'));
    assert.equal(impactRank(null), 0);
    assert.equal(worstImpact(['advisory', 'blocker', 'moderate']), 'blocker');
    assert.equal(worstImpact([]), null);
  });
});

describe('scan input validation', () => {
  it('rejects an HTML string with a message that says what to do', () => {
    assert.throws(
      () => scan('<div>not a document</div>' as unknown as Document),
      (error: unknown) =>
        error instanceof InvalidArgumentError &&
        error.message.includes('must be a Document or Element'),
    );
  });

  it('rejects other non-nodes', () => {
    for (const value of [42, [], true, Symbol('x')]) {
      assert.throws(() => scan(value as unknown as Document), InvalidArgumentError);
    }
  });

  it('rejects a malformed options object', () => {
    const dom = new JSDOM('<!doctype html><body><p>hi</p></body>');
    const document = dom.window.document as unknown as Document;
    try {
      assert.throws(() => scan(document, 'nonsense' as never), /scan\(options\) must be an object/);
      assert.throws(
        () => scan(document, { rules: 'nonsemantic-control' } as never),
        /scan\(options\)\.rules must be an array of strings/,
      );
      assert.throws(() => scan(document, { rules: ['no-such-rule'] }), /matched no known rule/);
    } finally {
      dom.window.close();
    }
  });

  it('accepts an Element as the root', () => {
    const dom = new JSDOM('<!doctype html><body><main><div onclick="x()">Buy</div></main></body>');
    try {
      const main = dom.window.document.querySelector('main');
      assert.ok(main);
      const results = scan(main as unknown as Element);
      assert.ok(results.violations.length >= 1);
    } finally {
      dom.window.close();
    }
  });

  it('does not crash when a rule throws', () => {
    // A rule whose evaluate throws is inconclusive, never a failed scan. The
    // canvas rule reads attributes that a detached element may not have.
    const dom = new JSDOM('<!doctype html><body><canvas width="400" height="300"></canvas></body>');
    try {
      const results = scan(dom.window.document as unknown as Document);
      assert.ok(Array.isArray(results.violations));
    } finally {
      dom.window.close();
    }
  });
});
