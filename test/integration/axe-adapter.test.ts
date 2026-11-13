/**
 * The optional axe-core adapter, against a real axe instance under jsdom.
 *
 * axe needs its globals and an Element context, so this test sets them up and
 * puts them back afterwards.
 */

import assert from 'node:assert/strict';
import axe from 'axe-core';
import { JSDOM } from 'jsdom';
import { describe, it } from 'vitest';

import { InvalidArgumentError } from '../../src/errors.js';
import { configure, run, toAxePayload } from '../../src/adapters/axe.js';
import { enrich } from '../../src/results.js';
import { scanDom } from '../../src/index.js';
import type { EnrichedFinding } from '../../src/results.js';

/**
 * What each engine found, in terms that are comparable between them.
 *
 * The two engines write node targets differently: axe emits its own short
 * selectors, Honeyguide emits a path. That is each engine's own business, so
 * the comparison resolves every target against its own document and compares
 * the ELEMENTS identified, plus the rule, the impact and the data each finding
 * carried. A finding that moved bucket, lost a node, pointed somewhere else or
 * dropped its data still shows up; a difference in selector syntax does not.
 */
function summarise(findings: readonly EnrichedFinding[], doc: Document): unknown[] {
  return findings
    .map((finding) => ({
      id: finding.id,
      impact: finding.honeyguide.agentImpact,
      nodes: finding.nodes
        .map((node) => ({
          element: resolveTarget(node.target, doc),
          data: node.data === null ? null : { ...node.data },
        }))
        .sort((left, right) => left.element.localeCompare(right.element))
        .map((node) => ({ ...node })),
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * The element a target points at, as markup.
 *
 * Every target must resolve: a selector that throws or finds nothing is not a
 * usable report, whichever engine produced it.
 */
function resolveTarget(target: readonly string[], doc: Document): string {
  const selector = target.join(' ');
  let element: Element | null = null;
  assert.doesNotThrow(() => {
    element = doc.querySelector(selector);
  }, `target is not a valid selector: ${selector}`);
  assert.ok(element !== null, `target matched no element: ${selector}`);
  return (element as unknown as Element).outerHTML.slice(0, 120);
}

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
  it('agrees with the standalone engine on the same document', async () => {
    // "Reports the same finding" has to be a comparison, not an assertion about
    // one rule id: an adapter that mapped nodes or classifications wrongly would
    // still satisfy a single-id check.
    const fixture = `<!doctype html><html lang="en"><body>
      <div onclick="buy()">Add to cart</div>
      <button>Checkout</button>
      <a href="/x">click here</a>
      <a href="/y">Read more</a>
      <button aria-haspopup="true">Menu</button>
      <canvas width="400" height="300"></canvas>
      <li draggable="true">Drag</li>
      <div class="g-recaptcha" data-sitekey="abc"></div>
      <main><h1>Shop</h1><p>${'Real copy. '.repeat(80)}</p></main>
    </body></html>`;

    const standaloneDom = new JSDOM(fixture);
    const adapterDom = new JSDOM(fixture);
    const previous = installGlobals(adapterDom);
    try {
      const standalone = scanDom(standaloneDom.window.document as unknown as Document);
      const viaAxe = await run(axe, adapterDom.window.document.documentElement);

      const adapterDoc = adapterDom.window.document as unknown as Document;
      const standaloneDoc = standaloneDom.window.document as unknown as Document;
      assert.deepEqual(
        summarise(viaAxe.violations, adapterDoc),
        summarise(standalone.violations, standaloneDoc),
        'violations differ between the adapter and the standalone engine',
      );
      assert.deepEqual(
        summarise(viaAxe.incomplete, adapterDoc),
        summarise(standalone.incomplete, standaloneDoc),
        'needs-review findings differ between the adapter and the standalone engine',
      );
      assert.equal(viaAxe.honeyguide.worstAgentImpact, standalone.honeyguide.worstAgentImpact);
      assert.deepEqual(
        { ...viaAxe.honeyguide.byAgentImpact },
        { ...standalone.honeyguide.byAgentImpact },
      );
      // A comparison of two empty lists proves nothing.
      assert.ok(viaAxe.violations.length >= 2, 'the fixture should produce several violations');
    } finally {
      restoreGlobals(previous);
      adapterDom.window.close();
      standaloneDom.window.close();
    }
  });

  it('sends no rule switch and no check options to axe', () => {
    const payload = toAxePayload();
    for (const rule of payload.rules) assert.equal('enabled' in rule, false, rule.id);
    for (const check of payload.checks) assert.equal('options' in check, false, check.id);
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

describe('enrich() over results that are not all Honeyguide rules', () => {
  it('gives every finding a metadata block, whatever rule produced it', async () => {
    // `AxeRunOptions.runOnly` is part of the adapter's public surface, and
    // using it to run Honeyguide's rules alongside axe's own returned findings
    // with no `honeyguide` key at all — while the declared type said the field
    // was always there. A caller reading `finding.honeyguide.agentImpact` got
    // a TypeError out of a function whose type said it could not happen.
    const dom = new JSDOM(
      '<!doctype html><html lang="en"><body><img src="a.png"><button></button>' +
        '<div onclick="buy()">Buy now</div></body></html>',
    );
    const previous = installGlobals(dom);
    try {
      const results = await run(axe, dom.window.document.documentElement, {
        runOnly: { type: 'tag', values: ['honeyguide', 'wcag2a'] },
      });
      const findings = [...results.violations, ...results.incomplete, ...results.passes];
      assert.ok(findings.length > 0, 'the run produced no findings to check');

      const foreign = findings.filter((finding) => !finding.id.startsWith('honeyguide-'));
      assert.ok(foreign.length > 0, "expected some of axe's own rules to run too");

      for (const finding of findings) {
        assert.ok(finding.honeyguide !== undefined, `${finding.id} has no metadata block`);
        assert.equal(typeof finding.id, 'string');
        assert.ok(Array.isArray(finding.nodes));
      }
      // A rule Honeyguide does not publish has no agent impact to state, and
      // says so rather than inventing one.
      for (const finding of foreign) {
        assert.equal(finding.honeyguide.agentImpact, null, finding.id);
      }
      for (const finding of findings.filter((entry) => entry.id.startsWith('honeyguide-'))) {
        assert.notEqual(finding.honeyguide.agentImpact, null, finding.id);
      }
      // And the summary counts only what it can attribute.
      assert.equal(Object.values(results.honeyguide.byAgentImpact).every(Number.isFinite), true);
    } finally {
      restoreGlobals(previous);
      dom.window.close();
    }
  });
});

describe('enrich() over axe\u2019s own node data', () => {
  it('keeps the node fields axe supplies and invents no severity', () => {
    // Rebuilding a node from its declared fields alone dropped
    // `failureSummary` -- axe's primary human-readable remediation string --
    // along with its any/all/none check detail and per-node impact, for every
    // consumer of `honeyguide/axe`. And axe sets `impact: null` on passes, so
    // substituting "moderate" reported a severity the run never produced.
    const axeShaped = {
      violations: [
        {
          id: 'image-alt',
          impact: 'critical',
          tags: ['wcag2a'],
          description: 'Images must have alternate text',
          help: 'Images must have alternate text',
          helpUrl: 'https://dequeuniversity.com/rules/axe/image-alt',
          nodes: [
            {
              any: [{ id: 'has-alt', data: null, message: 'Element has no alt' }],
              all: [],
              none: [],
              impact: 'critical',
              html: '<img src="a.png">',
              target: ['img'],
              failureSummary: 'Fix any of the following: Element has no alt',
            },
          ],
        },
      ],
      passes: [
        {
          id: 'html-lang-valid',
          impact: null,
          tags: [],
          description: 'd',
          help: 'h',
          helpUrl: 'u',
          nodes: [{ any: [], all: [], none: [], impact: null, html: '<html>', target: ['html'] }],
        },
      ],
    };

    const enriched = enrich(axeShaped as unknown as Parameters<typeof enrich>[0]);
    const node = enriched.violations[0]?.nodes[0] as unknown as Record<string, unknown>;
    assert.equal(node['failureSummary'], 'Fix any of the following: Element has no alt');
    assert.equal(node['impact'], 'critical');
    assert.ok(Array.isArray(node['any']), 'the check detail must survive');

    assert.equal(enriched.violations[0]?.impact, 'critical');
    assert.equal(enriched.passes[0]?.impact, null, 'a passing rule has no severity to report');
    // And the metadata block is still complete for a rule Honeyguide does not own.
    assert.equal(enriched.violations[0]?.honeyguide.agentImpact, null);
    assert.deepEqual([...(enriched.violations[0]?.honeyguide.references ?? ['missing'])], []);
  });
});
