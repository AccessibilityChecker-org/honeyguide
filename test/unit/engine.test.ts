/**
 * The scanning engine itself: registry integrity, the enriched summary, and
 * the validation of what callers hand it.
 */

import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { describe, it } from 'vitest';

import * as browserEntry from '../../src/browser.js';
import { InvalidArgumentError } from '../../src/errors.js';
import { enrich, getRule, meta, rules, scanDom } from '../../src/index.js';
import { runRules } from '../../src/core/engine.js';
import { defineRule } from '../../src/define-rule.js';
import { AGENT_IMPACT } from '../../src/severity.js';
import { impactRank, worstImpact } from '../../src/severity.js';
import { assertCostOrder, JSDOM_SCAN_ORDER } from '../support/cost.js';
import { scanHtml, violated, violatingNodes } from '../support/dom.js';
import { honeyguideError } from '../support/errors.js';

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
    // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
    assert.equal(getRule(42), null);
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
    assert.equal(results.honeyguide.byAgentImpact.blocker, 1);
    assert.equal(results.violations.length, 1);
    assert.equal(results.honeyguide.violationCount, 1);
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
      // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
      () => scanDom('<div>not a document</div>'),
      honeyguideError('INVALID_ARGUMENT', { received: 'a string' }),
    );
  });

  it('rejects other non-nodes', () => {
    for (const value of [42, [], true, Symbol('x')]) {
      // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
      assert.throws(() => scanDom(value), InvalidArgumentError);
    }
  });

  it('gives the same error from the browser entry point when no global document exists', () => {
    const noDocument = /^InvalidArgumentError: scanDom\(\) found no global document\./;
    assert.throws(() => browserEntry.scanDom(), noDocument);
    assert.throws(() => browserEntry.scanSerializable(), noDocument);
  });

  it('names `scanDom` in each error about the root', () => {
    assert.throws(
      () => scanDom(),
      /^InvalidArgumentError: scanDom\(\) found no global document\. .*scanDom\(new JSDOM\(html\)/,
    );
    const detached = { nodeType: 1, ownerDocument: null, querySelectorAll: () => [] };
    assert.throws(
      // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
      () => scanDom(detached),
      /scanDom\(root\) received an Element that is not attached/,
    );
    const fragment = new JSDOM('').window.document.createDocumentFragment();
    assert.throws(
      // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
      () => scanDom(fragment),
      /scanDom\(root\) must be a Document or Element, received a node of type 11\./,
    );
  });

  it('rejects a malformed options object', () => {
    const dom = new JSDOM('<!doctype html><body><p>hi</p></body>');
    const document = dom.window.document;
    try {
      assert.throws(
        // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
        () => scanDom(document, 'nonsense'),
        honeyguideError('INVALID_ARGUMENT', { path: 'scanDom(options)', expected: 'an object' }),
      );
      assert.throws(
        // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
        () => scanDom(document, { rules: 'nonsemantic-control' }),
        honeyguideError('INVALID_ARGUMENT', {
          path: 'scanDom(options).rules',
          expected: 'an array of strings',
        }),
      );
      assert.throws(
        () => scanDom(document, { rules: ['no-such-rule'] }),
        honeyguideError('INVALID_ARGUMENT', { unknown: ['honeyguide-no-such-rule'] }),
      );
    } finally {
      dom.window.close();
    }
  });

  it('rejects an empty list of rules', () => {
    const dom = new JSDOM('<!doctype html><body><p>hi</p></body>');
    try {
      assert.throws(
        () => scanDom(dom.window.document, { rules: [] }),
        (error: unknown) =>
          error instanceof InvalidArgumentError &&
          error.message === 'scanDom(options).rules matched no rule.',
      );
    } finally {
      dom.window.close();
    }
  });

  it('rejects an unknown option key instead of running the default scan', () => {
    const dom = new JSDOM('<!doctype html><body><p>hi</p></body>');
    try {
      assert.throws(
        // @ts-expect-error A JavaScript caller can pass a value of the wrong type.
        () => scanDom(dom.window.document, { rulez: ['x'] }),
        honeyguideError('INVALID_ARGUMENT', { unknownKeys: ['rulez'] }),
      );
    } finally {
      dom.window.close();
    }
  });

  it('rejects a typo alongside a real rule id rather than silently dropping it', () => {
    const dom = new JSDOM('<!doctype html><body><p>hi</p></body>');
    try {
      assert.throws(
        () =>
          scanDom(dom.window.document, {
            rules: ['nonsemantic-control', 'nonsemantic-controll'],
          }),
        honeyguideError('INVALID_ARGUMENT', { unknown: ['honeyguide-nonsemantic-controll'] }),
      );
    } finally {
      dom.window.close();
    }
  });

  it('accepts an Element as the root', () => {
    const dom = new JSDOM('<!doctype html><body><main><div onclick="x()">Buy</div></main></body>');
    try {
      const main = dom.window.document.querySelector('main');
      assert.ok(main);
      const results = scanDom(main);
      assert.equal(results.violations.length, 1);
    } finally {
      dom.window.close();
    }
  });

  it('finishes a scan when a page getter throws in the serializer of the engine', () => {
    const dom = new JSDOM(
      '<!doctype html><body><div class="broken">Buy</div><span class="worse">x</span></body>',
    );
    try {
      const { document } = dom.window;
      const throwing = {
        get(): never {
          throw new TypeError('page getter');
        },
      };
      const broken = document.querySelector('.broken');
      const worse = document.querySelector('.worse');
      assert.ok(broken && worse);
      // `id` breaks the CSS path, and `textContent` breaks the markup.
      Object.defineProperty(broken, 'id', throwing);
      Object.defineProperty(broken, 'textContent', throwing);
      for (const name of ['id', 'textContent', 'localName']) {
        Object.defineProperty(worse, name, throwing);
      }
      const rule = defineRule({
        id: 'test-fails-each',
        name: 'Fails each node',
        agentImpact: AGENT_IMPACT.ADVISORY,
        selector: '.broken, .worse',
        rationale: 'test fixture',
        remediation: 'test fixture',
        references: [],
        evaluate: (): boolean => false,
      });

      const results = runRules(document, [rule]);

      assert.deepEqual(results.errors, []);
      assert.deepEqual(
        results.violations.flatMap((finding) =>
          finding.nodes.map(({ target, html }) => ({ target, html })),
        ),
        [
          { target: ['div'], html: '<div>...</div>' },
          { target: ['*'], html: '<*>...</*>' },
        ],
      );
    } finally {
      dom.window.close();
    }
  });

  it('gives a camelCase SVG name or a custom element name as the fallback target', () => {
    const dom = new JSDOM(
      '<!doctype html><body><svg><foreignObject></foreignObject></svg><x-a.b></x-a.b></body>',
    );
    try {
      const { document } = dom.window;
      const nodes = [...document.querySelectorAll('svg > *, body > :not(svg)')];
      assert.equal(nodes.length, 2);
      for (const node of nodes) {
        Object.defineProperty(node, 'id', {
          get(): never {
            throw new TypeError('page getter');
          },
        });
      }
      const rule = defineRule({
        id: 'test-fails-odd-names',
        name: 'Fails odd names',
        agentImpact: AGENT_IMPACT.ADVISORY,
        selector: 'svg > *, body > :not(svg)',
        includeHidden: true,
        rationale: 'test fixture',
        remediation: 'test fixture',
        references: [],
        evaluate: (): boolean => false,
      });

      const results = runRules(document, [rule]);

      const targets = results.violations.flatMap((finding) =>
        finding.nodes.map((node) => node.target[0] ?? ''),
      );
      assert.deepEqual(targets, ['foreignObject', 'x-a\\.b']);
      for (const [index, target] of targets.entries()) {
        assert.equal(document.querySelector(target), nodes[index], target);
      }
    } finally {
      dom.window.close();
    }
  });

  for (const getter of ['tagName', 'parentElement', 'hasAttribute']) {
    it(`records a candidate with a throwing \`${getter}\` as an error of the rule`, () => {
      const dom = new JSDOM('<!doctype html><body><canvas id="c"></canvas></body>');
      try {
        const { document } = dom.window;
        const canvas = document.querySelector('canvas');
        assert.ok(canvas);
        Object.defineProperty(canvas, getter, {
          get(): never {
            throw new TypeError('page getter');
          },
        });

        const results = scanDom(document, { rules: ['canvas-no-fallback'] });

        assert.deepEqual(results.errors, [
          { ruleId: 'honeyguide-canvas-no-fallback', target: '#c', errorName: 'TypeError' },
        ]);
        const reported = [...results.violations, ...results.incomplete, ...results.passes];
        assert.deepEqual(reported, []);
        assert.deepEqual(results.inapplicable, []);
      } finally {
        dom.window.close();
      }
    });
  }

  it('records a throwing rule in `errors`, not in `incomplete`, and keeps going', () => {
    // An assertion that `violations` is an array holds with and without exception isolation. This
    // test runs a rule that throws, proves that the engine called it, and proves that the next rule
    // ran.
    const dom = new JSDOM('<!doctype html><body><p id="target">hi</p></body>');
    try {
      let thrown = 0;
      let laterRuleRan = 0;

      const exploding = defineRule({
        id: 'test-exploding',
        name: 'Exploding',
        agentImpact: AGENT_IMPACT.SERIOUS,
        selector: 'p',
        rationale: 'test fixture',
        remediation: 'test fixture',
        references: [],
        evaluate() {
          thrown += 1;
          throw new Error('rule blew up');
        },
      });
      const afterwards = defineRule({
        id: 'test-afterwards',
        name: 'Afterwards',
        agentImpact: AGENT_IMPACT.ADVISORY,
        selector: 'p',
        rationale: 'test fixture',
        remediation: 'test fixture',
        references: [],
        evaluate() {
          laterRuleRan += 1;
          return true;
        },
      });

      const results = runRules(dom.window.document, [exploding, afterwards]);

      assert.equal(thrown, 1, 'the throwing rule was never invoked');
      assert.equal(laterRuleRan, 1, 'the engine stopped after the exception');
      assert.deepEqual(results.errors, [
        { ruleId: 'honeyguide-test-exploding', target: '#target', errorName: 'Error' },
      ]);
      const reported = [...results.violations, ...results.incomplete, ...results.passes];
      assert.ok(
        !reported.some((finding) => finding.id === 'honeyguide-test-exploding'),
        'a throwing rule must not report its node with the normal rule message',
      );
      assert.ok(results.passes.some((finding) => finding.id === 'honeyguide-test-afterwards'));
    } finally {
      dom.window.close();
    }
  });

  it('records an invalid selector and a throw in `matches` as one error each, and only there', () => {
    const dom = new JSDOM('<!doctype html><body><p>hi</p><p>there</p></body>');
    try {
      const fixture = {
        agentImpact: AGENT_IMPACT.ADVISORY,
        rationale: 'test fixture',
        remediation: 'test fixture',
        references: [],
        evaluate: (): boolean => true,
      };
      const badSelector = defineRule({
        ...fixture,
        id: 'test-bad-selector',
        name: 'Bad selector',
        selector: 'p[',
      });
      const badMatches = defineRule({
        ...fixture,
        id: 'test-bad-matches',
        name: 'Bad matches',
        selector: 'p',
        matches() {
          throw new RangeError('matches blew up');
        },
      });

      const results = runRules(dom.window.document, [badSelector, badMatches]);

      assert.deepEqual(results.errors, [
        { ruleId: 'honeyguide-test-bad-selector', target: null, errorName: 'SyntaxError' },
        { ruleId: 'honeyguide-test-bad-matches', target: null, errorName: 'RangeError' },
      ]);
      // A rule that threw has candidates that the engine could not test, so it is not inapplicable.
      assert.deepEqual(results.inapplicable, []);
    } finally {
      dom.window.close();
    }
  });

  it('names a thrown value without a readable string `name` `Error`', () => {
    const dom = new JSDOM('<!doctype html><body><p id="only">hi</p></body>');
    try {
      const fixture = {
        agentImpact: AGENT_IMPACT.ADVISORY,
        selector: 'p',
        rationale: 'test fixture',
        remediation: 'test fixture',
        references: [],
      };
      const throwsString = defineRule({
        ...fixture,
        id: 'test-throws-string',
        name: 'Throws a string',
        evaluate() {
          // oxlint-disable-next-line typescript/only-throw-error -- the test needs a non-Error value.
          throw 'plain string';
        },
      });
      const throwsHostile = defineRule({
        ...fixture,
        id: 'test-throws-hostile',
        name: 'Throws a value with a throwing name',
        evaluate() {
          // oxlint-disable-next-line typescript/only-throw-error -- the test needs a non-Error value.
          throw {
            get name(): never {
              throw new TypeError('name getter');
            },
          };
        },
      });
      const results = runRules(dom.window.document, [throwsString, throwsHostile]);
      assert.deepEqual(results.errors, [
        { ruleId: 'honeyguide-test-throws-string', target: '#only', errorName: 'Error' },
        { ruleId: 'honeyguide-test-throws-hostile', target: '#only', errorName: 'Error' },
      ]);
    } finally {
      dom.window.close();
    }
  });
});

describe('reported targets', () => {
  /** Every target a scan reports must find the element it names. */
  function assertTargetsResolve(html: string): void {
    const dom = new JSDOM(html);
    try {
      const doc = dom.window.document;
      const results = scanDom(doc);
      const findings = [...results.violations, ...results.incomplete];
      assert.ok(findings.length > 0, 'fixture produced no findings to check');
      for (const finding of findings) {
        for (const node of finding.nodes) {
          for (const selector of node.target) {
            const found = doc.querySelector(selector);
            assert.ok(found !== null, `target ${JSON.stringify(selector)} resolves to nothing`);
          }
        }
      }
    } finally {
      dom.window.close();
    }
  }

  it('escapes ids that are not valid CSS identifiers', () => {
    // CSS.escape does not exist in Node, so each CLI run and each jsdom run uses the fallback. A
    // leading digit needs a hex escape: `#\\2col` parses as U+002C followed by `ol` and matches
    // nothing.
    assert.equal(typeof (globalThis as { CSS?: unknown }).CSS, 'undefined');
    for (const id of ['2col', '-1thing', ':r0:', 'w-1/2', 'a b', '--x', 'ünï']) {
      assertTargetsResolve(
        `<!doctype html><body><div id="${id}" onclick="buy()">Buy now</div></body>`,
      );
    }
  });
});

describe('messages shown to a reader', () => {
  it('fills a message from the data that a rule recorded', () => {
    const dom = new JSDOM('<!doctype html><body><p id="x">hi</p></body>');
    try {
      const rule = defineRule({
        id: 'test-filled-token',
        name: 'Filled token',
        agentImpact: AGENT_IMPACT.SERIOUS,
        selector: 'p',
        rationale: 'test fixture',
        remediation: 'test fixture',
        references: [],
        messages: { fail: 'expected "{{expected}}" here' },
        evaluate() {
          this.data({ expected: 'Buy now' });
          return false;
        },
      });
      const results = runRules(dom.window.document, [rule]);
      assert.equal(results.violations[0]?.nodes[0]?.message, 'expected "Buy now" here');
    } finally {
      dom.window.close();
    }
  });

  it('never ships raw template syntax when a rule recorded no data', () => {
    const dom = new JSDOM('<!doctype html><body><p id="x">hi</p></body>');
    try {
      const rule = defineRule({
        id: 'test-unfilled-token',
        name: 'Unfilled token',
        agentImpact: AGENT_IMPACT.SERIOUS,
        selector: 'p',
        rationale: 'test fixture',
        remediation: 'This control needs a name an agent can read. Add an aria-label.',
        references: [],
        messages: { fail: 'expected "{{expected}}" here' },
        evaluate() {
          // Reports a failure without a call of this.data(...), on purpose.
          return false;
        },
      });
      const results = runRules(dom.window.document, [rule]);
      const message = results.violations[0]?.nodes[0]?.message ?? '';
      assert.doesNotMatch(message, /\{\{/, `a placeholder reached the reader: ${message}`);
      assert.equal(message, 'This control needs a name an agent can read.');
    } finally {
      dom.window.close();
    }
  });
});

describe('enrich() with caller-supplied results', () => {
  it('keeps each valid entry of `errors`, and drops an entry without a string `ruleId`', () => {
    const enriched = enrich({
      errors: [
        { ruleId: 'honeyguide-a', target: '#x', errorName: 'TypeError' },
        { ruleId: 'honeyguide-b', target: 7, errorName: 42 },
        { ruleId: 'honeyguide-c', target: '#z', errorName: '' },
        { target: '#y', errorName: 'Error' },
        'not a record',
      ],
    });
    assert.deepEqual(enriched.errors, [
      { ruleId: 'honeyguide-a', target: '#x', errorName: 'TypeError' },
      { ruleId: 'honeyguide-b', target: null, errorName: 'Error' },
      { ruleId: 'honeyguide-c', target: '#z', errorName: 'Error' },
    ]);
    assert.deepEqual(enrich({ errors: 'not a list' }).errors, []);
  });

  it('passes the errors of a scan through `scanDom` and the browser entry', () => {
    const dom = new JSDOM('<!doctype html><body><canvas id="c"></canvas></body>');
    try {
      const { document } = dom.window;
      const canvas = document.querySelector('canvas');
      assert.ok(canvas);
      Object.defineProperty(canvas, 'parentElement', {
        get(): never {
          throw new TypeError('page getter');
        },
      });
      const expected = [
        { ruleId: 'honeyguide-canvas-no-fallback', target: '#c', errorName: 'TypeError' },
      ];
      const options = { rules: ['canvas-no-fallback'] };
      assert.deepEqual(scanDom(document, options).errors, expected);
      assert.deepEqual(browserEntry.scanSerializable(document, options).errors, expected);
    } finally {
      dom.window.close();
    }
  });

  it('counts only the four declared impact levels', () => {
    // `enrich` accepts each object shaped like a results object, so the level is caller data. An
    // unknown level must not write `undefined + 1` to a key outside ImpactTally, and the summary
    // must still count the finding.
    const enriched = enrich({
      violations: [
        // A partial block: the caller stated a level and nothing else.
        { id: 'a', nodes: [], honeyguide: { agentImpact: 'blocker' } },
        { id: 'b', nodes: [], honeyguide: { agentImpact: 'critical' } },
        { id: 'c', nodes: [], honeyguide: { agentImpact: '__proto__' } },
      ],
    });

    // Every declared field must be present, not just the one that is checked
    // to decide whether the block came from Honeyguide's own engine.
    const meta = enriched.violations[0]?.honeyguide;
    assert.ok(meta !== undefined);
    assert.deepEqual([...meta.references], []);
    assert.equal(meta.rationale, null);
    assert.equal(meta.wcag, null);

    const tally = enriched.honeyguide.byAgentImpact;
    assert.deepEqual(Object.keys(tally).sort(), ['advisory', 'blocker', 'moderate', 'serious']);
    for (const count of Object.values(tally)) {
      assert.ok(Number.isFinite(count), `tally holds ${String(count)}`);
    }
    assert.equal(tally.blocker, 1);
    assert.equal(enriched.honeyguide.violationCount, 3);
    assert.equal(({} as Record<string, unknown>)['__proto__polluted'], undefined);
  });
});

describe('what a rule records reaches the result', () => {
  it('reports the elements a rule named with relatedNodes()', () => {
    // Both engines keep the elements of `this.relatedNodes()`: the context stores them, and
    // `NodeResult` has `relatedTargets` for them.
    const dom = new JSDOM(
      '<!doctype html><body><button id="go">Go</button><label id="lab">Go</label></body>',
    );
    try {
      const doc = dom.window.document;
      const rule = defineRule({
        id: 'test-related',
        name: 'Related',
        agentImpact: AGENT_IMPACT.SERIOUS,
        selector: 'button',
        rationale: 'test fixture',
        remediation: 'test fixture',
        references: [],
        evaluate(node) {
          const label = node.ownerDocument?.getElementById('lab');
          if (label !== null && label !== undefined) this.relatedNodes([label]);
          return false;
        },
      });

      const results = runRules(doc, [rule]);
      const node = results.violations[0]?.nodes[0];
      assert.deepEqual([...(node?.relatedTargets ?? [])], ['#lab']);
      assert.ok(doc.querySelector(node?.relatedTargets[0] ?? '') !== null);
    } finally {
      dom.window.close();
    }
  });

  it('leaves relatedTargets empty for a rule that names none', () => {
    const dom = new JSDOM('<!doctype html><body><div onclick="x()">Buy</div></body>');
    try {
      const results = scanDom(dom.window.document);
      assert.deepEqual([...(results.violations[0]?.nodes[0]?.relatedTargets ?? ['missing'])], []);
    } finally {
      dom.window.close();
    }
  });
});

describe('cost of serializing results', () => {
  it('stays linear in sibling count when many nodes are reported', async () => {
    // `[...parent.children].filter(...).indexOf(element)` copies a live collection and then
    // searches it, for each reported node and for each ancestor. That is quadratic in the sibling
    // count, inside `scanDom()`, which has no deadline and no abort signal.
    const doms: JSDOM[] = [];
    const reported = (doc: Document): number => {
      const results = scanDom(doc, { rules: ['ambiguous-control-name'] });
      return (
        (results.violations[0]?.nodes.length ?? 0) + (results.incomplete[0]?.nodes.length ?? 0)
      );
    };
    try {
      await assertCostOrder(
        { order: JSDOM_SCAN_ORDER, what: 'sibling findings', size: 1_000 },
        (count) => {
          const links = '<a href="/x">click here</a>'.repeat(count);
          const dom = new JSDOM(`<!doctype html><body><div>${links}</div></body>`);
          doms.push(dom);
          const doc = dom.window.document;
          assert.equal(reported(doc), count, 'every sibling should be reported');
          return doc;
        },
        reported,
      );
    } finally {
      for (const dom of doms) dom.window.close();
    }
  });

  it('numbers nth-of-type from the element\u2019s real position', () => {
    const dom = new JSDOM(
      '<!doctype html><body><div><span>a</span><a href=/1 onclick="x()">Go</a>' +
        '<span>b</span><a href=/2 onclick="x()">Go</a><p>c</p><a href=/3 onclick="x()">Go</a>' +
        '</div><div><a href=/only onclick="x()">Go</a></div></body>',
    );
    try {
      const doc = dom.window.document;
      const results = scanDom(doc);
      const targets = [...results.violations, ...results.incomplete]
        .flatMap((finding) => finding.nodes)
        .map((node) => node.target[0] ?? '');
      assert.ok(targets.length > 0);
      for (const target of targets) {
        assert.ok(doc.querySelector(target) !== null, `${target} resolves to nothing`);
      }
      // A lone element of its tag gets no index; one of several gets its own.
      assert.ok(
        targets.some((target) => target.endsWith('a:nth-of-type(3)')),
        targets.join(' | '),
      );
      assert.ok(
        targets.some((target) => target.endsWith('div:nth-of-type(2) > a')),
        targets.join(' | '),
      );
    } finally {
      dom.window.close();
    }
  });
});

describe('targets', () => {
  it('keeps a shadow-DOM target instead of dropping it', () => {
    // axe writes a shadow-DOM target as a nested array, one selector for each boundary. The result
    // must keep those targets.
    const enriched = enrich({
      violations: [
        { id: 'x', nodes: [{ target: [['#host', 'button']], html: '' }] },
        { id: 'y', nodes: [{ target: ['#plain'], html: '' }] },
      ],
    });
    assert.deepEqual([...(enriched.violations[0]?.nodes[0]?.target ?? [])], ['#host >>> button']);
    assert.deepEqual([...(enriched.violations[1]?.nodes[0]?.target ?? [])], ['#plain']);
  });

  it('gives two look-alike elements two different targets', () => {
    const dom = new JSDOM(
      '<!doctype html><body>' +
        '<section><div class="card"><a href="/a">click here</a></div></section>' +
        '<section><div class="card"><a href="/b">click here</a></div></section>' +
        '</body>',
    );
    try {
      const doc = dom.window.document;
      const results = scanDom(doc);
      const targets = results.violations.flatMap((finding) =>
        finding.nodes.map((node) => node.target[0] ?? ''),
      );
      assert.equal(targets.length, 2);
      assert.equal(
        new Set(targets).size,
        targets.length,
        `targets collide: ${targets.join(' | ')}`,
      );
      for (const target of targets) assert.equal(doc.querySelectorAll(target).length, 1, target);
    } finally {
      dom.window.close();
    }
  });

  it('keeps unique-id targets when the page breaks the `id` of another element', () => {
    const dom = new JSDOM(
      '<!doctype html><body><div id="wrap"><a id="buy">Buy</a><a>More</a></div>' +
        '<p id="evil">x</p></body>',
    );
    try {
      const { document } = dom.window;
      const evil = document.querySelector('#evil');
      assert.ok(evil);
      Object.defineProperty(evil, 'id', {
        get(): never {
          throw new TypeError('page getter');
        },
      });
      const rule = defineRule({
        id: 'test-fails-links',
        name: 'Fails each link',
        agentImpact: AGENT_IMPACT.ADVISORY,
        selector: 'a',
        rationale: 'test fixture',
        remediation: 'test fixture',
        references: [],
        evaluate: (): boolean => false,
      });

      const results = runRules(document, [rule]);

      assert.deepEqual(
        results.violations.flatMap((finding) => finding.nodes.map((node) => node.target)),
        [['#buy'], ['#wrap > a:nth-of-type(2)']],
      );
      assert.deepEqual(results.errors, []);
    } finally {
      dom.window.close();
    }
  });
});

describe('targets across the shapes that collide', () => {
  it('never hands two reported elements the same target', () => {
    const shapes = [
      // duplicate id on two different links
      '<a id="dup" href="/1">click here</a><a id="dup" href="/2">click here</a>',
      // an ancestor with a duplicate id
      '<div id="box"><a href="/1">click here</a></div><div id="box"><a href="/2">click here</a></div>',
      // same-tag siblings with different classes
      '<div><a class="x" href="/1">click here</a><a class="y" href="/2">click here</a></div>',
    ];
    for (const body of shapes) {
      const dom = new JSDOM(`<!doctype html><body>${body}</body>`);
      try {
        const doc = dom.window.document;
        const targets = scanDom(doc).violations.flatMap((finding) =>
          finding.nodes.map((node) => node.target[0] ?? ''),
        );
        assert.equal(targets.length, 2, body);
        assert.equal(new Set(targets).size, targets.length, `collide: ${targets.join(' | ')}`);
        for (const target of targets) assert.equal(doc.querySelectorAll(target).length, 1, target);
      } finally {
        dom.window.close();
      }
    }
  });

  it('serialises node markup the way outerHTML would, one level deep', () => {
    const dom = new JSDOM(
      '<!doctype html><body><img onclick="a()" alt="x" src="t.png">' +
        '<div onclick="b()" title="a<b>c &quot;q&quot; &amp;">text</div></body>',
    );
    try {
      const html = scanDom(dom.window.document)
        .violations.flatMap((finding) => finding.nodes.map((node) => node.html))
        .join('\n');
      assert.match(html, /<img onclick="a\(\)" alt="x" src="t.png">/);
      assert.doesNotMatch(html, /<\/img>/, 'a void element has no end tag');
      assert.match(html, /title="a&lt;b&gt;c &quot;q&quot; &amp;"/);
    } finally {
      dom.window.close();
    }
  });

  it('escapes the text of a node that it cuts', () => {
    // A page that shows markup as text, such as a comment, has it escaped.
    const text = `&lt;img src=x&gt; &amp; ${'word '.repeat(20)}`;
    const dom = new JSDOM(`<!doctype html><body><div onclick="b()">${text}</div></body>`);
    try {
      const [html] = scanDom(dom.window.document as unknown as Document).violations.flatMap(
        (finding) => finding.nodes.map((node) => node.html),
      );
      assert.equal(
        html,
        `<div onclick="b()">&lt;img src=x&gt; &amp; ${'word '.repeat(12)}wor...</div>`,
      );
    } finally {
      dom.window.close();
    }
  });
});
