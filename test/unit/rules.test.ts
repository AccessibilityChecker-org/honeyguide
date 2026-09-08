/**
 * The element-level rules. Each one gets a violating (or needs-review) fixture
 * and a passing fixture, isolated to that rule so page-level rules do not bleed
 * into the result.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { needsReview, scanHtml, violated } from '../support/dom.js';

describe('nonsemantic-control', () => {
  const only = 'nonsemantic-control';

  it('flags a div with an inline click handler', () => {
    assert.ok(violated(scanHtml('<div onclick="buy()">Add to cart</div>', { only }), only));
  });

  it('passes real interactive elements', () => {
    const results = scanHtml(
      '<button onclick="buy()">Add to cart</button><a href="/cart">Cart</a>',
      { only },
    );
    assert.ok(!violated(results, only));
  });

  it('passes a div given a role and a tabindex', () => {
    const results = scanHtml('<div role="button" tabindex="0" onclick="buy()">Buy</div>', { only });
    assert.ok(!violated(results, only));
  });
});

describe('ambiguous-control-name', () => {
  const only = 'ambiguous-control-name';

  it('fails a name that is meaningless in any context', () => {
    assert.ok(violated(scanHtml('<a href="/x">click here</a>', { only }), only));
    assert.ok(violated(scanHtml('<button>&rsaquo;</button>', { only }), only));
  });

  it('flags a context-dependent generic for review rather than failing it', () => {
    const results = scanHtml('<a href="/x">Read more</a>', { only });
    assert.ok(needsReview(results, only));
    assert.ok(!violated(results, only), 'WCAG 2.4.4 allows generic text with context');
  });

  it('passes a purposeful name', () => {
    const results = scanHtml('<a href="/x">Add LiverMD to cart</a>', { only });
    assert.ok(!violated(results, only) && !needsReview(results, only));
  });
});

describe('disclosure-missing-expanded', () => {
  const only = 'disclosure-missing-expanded';

  it('flags a popup trigger with no aria-expanded for review', () => {
    const results = scanHtml('<button aria-haspopup="true">Menu</button>', { only });
    assert.ok(needsReview(results, only));
    assert.ok(!violated(results, only), 'aria-expanded is ARIA-optional and rarely blocks');
  });

  it('passes a trigger that carries the state', () => {
    const results = scanHtml('<button aria-haspopup="true" aria-expanded="false">Menu</button>', {
      only,
    });
    assert.ok(!violated(results, only) && !needsReview(results, only));
  });

  it('leaves required-state roles to conformance tooling', () => {
    const results = scanHtml('<div role="checkbox">Subscribe</div>', { only });
    assert.ok(!violated(results, only) && !needsReview(results, only));
  });
});

describe('input-missing-autocomplete', () => {
  const only = 'input-missing-autocomplete';

  it('fails an identity field inside a real checkout form', () => {
    const form = `<form>
      <input name="email" type="email">
      <input name="first_name"><input name="last_name"><input name="address1">
    </form>`;
    assert.ok(violated(scanHtml(form, { only }), only));
  });

  it('passes a form whose fields all carry tokens', () => {
    const form = `<form>
      <input name="email" type="email" autocomplete="email">
      <input name="first_name" autocomplete="given-name">
      <input name="last_name" autocomplete="family-name">
      <input name="address1" autocomplete="address-line1">
    </form>`;
    assert.ok(!violated(scanHtml(form, { only }), only));
  });

  it('treats a lone newsletter field as needs-review, not a checkout barrier', () => {
    const results = scanHtml('<label>Email <input name="email" type="email"></label>', { only });
    assert.ok(needsReview(results, only));
    assert.ok(!violated(results, only));
  });

  it('ignores a search box', () => {
    const results = scanHtml('<input name="q" type="search" placeholder="Search">', { only });
    assert.ok(!violated(results, only) && !needsReview(results, only));
  });
});

describe('canvas-no-fallback', () => {
  const only = 'canvas-no-fallback';

  it('flags a large unlabelled canvas for review', () => {
    assert.ok(needsReview(scanHtml('<canvas width="400" height="300"></canvas>', { only }), only));
  });

  it('passes a canvas with sub-DOM fallback', () => {
    const html =
      '<canvas width="400" height="300"><table><tr><td>Seat 1A</td></tr></table></canvas>';
    assert.ok(!needsReview(scanHtml(html, { only }), only));
  });

  it('passes a canvas marked decorative', () => {
    const html = '<canvas width="400" height="300" aria-hidden="true"></canvas>';
    assert.ok(!needsReview(scanHtml(html, { only }), only));
  });

  it('ignores a tiny canvas', () => {
    assert.ok(!needsReview(scanHtml('<canvas width="16" height="16"></canvas>', { only }), only));
  });
});

describe('pointer-only-interaction', () => {
  const only = 'pointer-only-interaction';

  it('flags hover-only and drag-only affordances for review', () => {
    assert.ok(
      needsReview(scanHtml('<div onmouseover="openMenu()">Products</div>', { only }), only),
    );
    assert.ok(needsReview(scanHtml('<li draggable="true">Item</li>', { only }), only));
  });

  it('passes when a click or keyboard path exists', () => {
    const html = '<div onmouseover="openMenu()" onclick="openMenu()" tabindex="0">Products</div>';
    assert.ok(!needsReview(scanHtml(html, { only }), only));
  });
});

describe('agent-blocking-captcha', () => {
  const only = 'agent-blocking-captcha';

  it('flags an interactive challenge widget on the path', () => {
    const html = '<form><div class="g-recaptcha" data-sitekey="abc"></div></form>';
    assert.ok(violated(scanHtml(html, { only }), only));
    assert.ok(violated(scanHtml('<div class="cf-turnstile"></div>', { only }), only));
  });

  it('does not flag a form without one', () => {
    assert.ok(!violated(scanHtml('<form><input name="email"></form>', { only }), only));
  });
});

describe('client-rendered-shell', () => {
  const only = 'client-rendered-shell';

  it('flags an empty app shell for review', () => {
    assert.ok(needsReview(scanHtml('<div id="root"></div>', { only }), only));
  });

  it('passes content-rich server HTML', () => {
    const html = `<main>${'Real server-rendered product copy. '.repeat(60)}</main>`;
    const results = scanHtml(html, { only });
    assert.ok(!needsReview(results, only) && !violated(results, only));
  });
});
