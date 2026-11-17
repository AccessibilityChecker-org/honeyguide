/**
 * The element-level rules. Each one gets a violating (or needs-review) fixture
 * and a passing fixture, isolated to that rule so page-level rules do not bleed
 * into the result.
 */

import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { describe, it } from 'vitest';

import { scanDom } from '../../src/index.js';
import { assertCostOrder, JSDOM_SCAN_ORDER } from '../support/cost.js';
import { needsReview, outcomesOf, scanHtml, violated, violatingNodes } from '../support/dom.js';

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
    assert.deepEqual(outcomesOf(results, only), ['inapplicable']);
  });

  it('passes a div given a role and a tabindex', () => {
    const results = scanHtml('<div role="button" tabindex="0" onclick="buy()">Buy</div>', { only });
    assert.deepEqual(outcomesOf(results, only), ['inapplicable']);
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
    assert.deepEqual(outcomesOf(results, only), ['passes']);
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
    assert.deepEqual(outcomesOf(results, only), ['passes']);
  });

  it('leaves required-state roles to conformance tooling', () => {
    const results = scanHtml('<div role="checkbox">Subscribe</div>', { only });
    assert.ok(!violated(results, only) && !needsReview(results, only));
  });
});

describe('input-missing-autocomplete', () => {
  const only = 'input-missing-autocomplete';

  it('re-reads the labels when the document changed between scans', () => {
    // The `for=` index is kept for each document. A framework re-render (new label nodes, the same
    // count) must not leave each entry detached: each field would lose its label text, and the rule
    // would report `inapplicable`.
    const field = (index: number, label: string): string =>
      `<label for="g${index}">${label}</label><input id="g${index}" name="q${index}">`;
    const form =
      '<form>' +
      [field(0, 'First name'), field(1, 'Last name'), field(2, 'Postcode'), field(3, 'Phone')].join(
        '',
      ) +
      '</form>';

    const dom = new JSDOM(`<!doctype html><html><body>${form}</body></html>`);
    try {
      const doc = dom.window.document;
      const reported = (): string[] =>
        [
          ...scanDom(doc, { rules: [only] }).violations,
          ...scanDom(doc, { rules: [only] }).incomplete,
        ]
          .flatMap((finding) => finding.nodes)
          .map((node) => String(node.data?.['expected'] ?? '?'));

      assert.deepEqual(reported().sort(), ['family-name', 'given-name', 'postal-code', 'tel']);

      // Same markup, same label count, all-new nodes: what a framework
      // re-render leaves behind.
      const element = doc.querySelector('form');
      assert.ok(element !== null);
      const markup = element.outerHTML;
      element.replaceWith(doc.createRange().createContextualFragment(markup));
      assert.deepEqual(
        reported().sort(),
        ['family-name', 'given-name', 'postal-code', 'tel'],
        'a re-rendered form must still be measured',
      );

      // The rule must also read a label with new text on the same element again.
      const label = doc.querySelector('label[for="g0"]');
      assert.ok(label !== null);
      label.textContent = 'Credit card number';
      assert.ok(reported().includes('cc-number'), reported().join(' | '));
    } finally {
      dom.window.close();
    }
  });

  it('scales to a large labelled form', async () => {
    // The label lookup, the identity-field walk and the label index must not each run again for
    // each node: together they are cubic in the form size, and `scanDom()` has no deadline and no
    // abort signal.
    const field = (index: number): string =>
      `<label for="f${index}">Email ${index}</label><input id="f${index}" name="email${index}">`;
    const form = (count: number): string =>
      `<form>${Array.from({ length: count }, (_unused, index) => field(index)).join('')}</form>`;

    const results = scanHtml(form(400), { only });
    assert.equal(results.violations[0]?.nodes.length, 400, 'every field should still be reported');

    const doms: JSDOM[] = [];
    try {
      await assertCostOrder(
        { order: JSDOM_SCAN_ORDER, what: 'labelled fields in one form', size: 400 },
        (count) => {
          const dom = new JSDOM(
            `<!doctype html><html lang="en"><body>${form(count)}</body></html>`,
          );
          doms.push(dom);
          return dom.window.document;
        },
        (doc) => scanDom(doc, { rules: [only] }),
      );
    } finally {
      for (const dom of doms) dom.window.close();
    }
  });

  it('reads a label bound by for= and one that wraps the field', () => {
    const withLabel = scanHtml(
      '<form><label for="e">Email address</label><input id="e" name="q">' +
        '<label>Full name<input name="n2"></label><input name="n3" placeholder="Street address">' +
        '</form>',
      { only },
    );
    const reported = [...withLabel.violations, ...withLabel.incomplete]
      .flatMap((finding) => finding.nodes)
      .map((node) => node.data?.['expected']);
    // `email` comes from the for=-bound label (`name="q"` says nothing),
    // `name` from the wrapping label, `address-line1` from the placeholder.
    assert.deepEqual([...reported].sort(), ['address-line1', 'email', 'name']);
  });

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
    assert.deepEqual(outcomesOf(scanHtml(form, { only }), only), ['passes']);
  });

  it('treats a lone newsletter field as needs-review, not a checkout barrier', () => {
    const results = scanHtml('<label>Email <input name="email" type="email"></label>', { only });
    assert.ok(needsReview(results, only));
    assert.ok(!violated(results, only));
  });

  it('ignores a search box', () => {
    const results = scanHtml('<input name="q" type="search" placeholder="Search">', { only });
    assert.deepEqual(outcomesOf(results, only), ['inapplicable']);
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
    assert.deepEqual(outcomesOf(scanHtml(html, { only }), only), ['passes']);
  });

  it('passes a canvas marked decorative', () => {
    const html = '<canvas width="400" height="300" aria-hidden="true"></canvas>';
    assert.deepEqual(outcomesOf(scanHtml(html, { only }), only), ['inapplicable']);
  });

  it('ignores a tiny canvas', () => {
    const results = scanHtml('<canvas width="16" height="16"></canvas>', { only });
    assert.deepEqual(outcomesOf(results, only), ['inapplicable']);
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
    assert.deepEqual(outcomesOf(scanHtml(html, { only }), only), ['inapplicable']);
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
    const results = scanHtml('<form><input name="email"></form>', { only });
    assert.deepEqual(outcomesOf(results, only), ['inapplicable']);
  });

  it('flags a reCAPTCHA v2 widget but not the frame of the invisible v3 badge', () => {
    const html =
      '<div class="g-recaptcha" data-sitekey="abc"></div>' +
      '<div class="grecaptcha-badge"><div class="grecaptcha-logo">' +
      '<iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/api2/anchor?k=abc&amp;size=invisible"></iframe>' +
      '</div></div>';
    const nodes = violatingNodes(scanHtml(html, { only }), only);
    assert.deepEqual(
      nodes.map((node) => node.target),
      [['body > div.g-recaptcha:nth-of-type(1)']],
    );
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
    assert.deepEqual(outcomesOf(results, only), ['passes']);
  });
});

describe('elements outside the accessibility tree are not barriers', () => {
  it('does not report a clickable div inside a hidden container', () => {
    // A `display: none` menu does not block an agent, so the rule must not report it.
    for (const wrapper of [
      '<div hidden>',
      '<div style="display:none">',
      '<div aria-hidden="true">',
    ]) {
      const results = scanHtml(`${wrapper}<div onclick="go()">Buy now</div></div>`, {
        only: 'nonsemantic-control',
      });
      assert.deepEqual(outcomesOf(results, 'nonsemantic-control'), ['inapplicable'], wrapper);
    }
    // The same control, visible, is still reported.
    const shown = scanHtml('<div><div onclick="go()">Buy now</div></div>', {
      only: 'nonsemantic-control',
    });
    assert.equal(violated(shown, 'nonsemantic-control'), true);
  });

  it('does not report a control under hidden="until-found" in a browser', () => {
    // Chrome gives the string 'until-found' for the `hidden` property and
    // `display: block` for the element. jsdom gives `true`.
    const dom = new JSDOM(
      '<!doctype html><div id="panel" hidden="until-found"><div onclick="go()">Buy now</div></div>',
    );
    try {
      const panel = dom.window.document.querySelector('#panel');
      Object.defineProperty(panel, 'hidden', { value: 'until-found' });
      const results = scanDom(dom.window.document, {
        rules: ['nonsemantic-control'],
      });
      assert.equal(violated(results, 'nonsemantic-control'), false);
    } finally {
      dom.window.close();
    }
  });
});

describe('the jsdom version decides how the scan reads the hidden state', () => {
  // A later rule shows the second menu again. Only the cascade knows that.
  const MENUS =
    '<!doctype html><style>.menu { display: none } .menu.open { display: block }</style>' +
    '<div class="menu"><div onclick="go()">Closed</div></div>' +
    '<div class="menu open"><div onclick="go()">Open</div></div>' +
    '<div onclick="go()">Buy now</div>';

  function reportedBy(major: number): (string | undefined)[] {
    const dom = new JSDOM(MENUS);
    Object.defineProperty(dom.window.navigator, 'userAgent', {
      value: `Mozilla/5.0 (linux) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/${major}.0.1`,
    });
    try {
      const results = scanDom(dom.window.document, {
        rules: ['nonsemantic-control'],
      });
      return violatingNodes(results, 'nonsemantic-control').map((node) => node.target[0]);
    } finally {
      dom.window.close();
    }
  }

  it('reads the declared styles of a jsdom before 31', () => {
    assert.deepEqual(reportedBy(30), ['body > div:nth-of-type(3)']);
  });

  it('reads the cascade of jsdom 31 and of a later jsdom', () => {
    const shown = ['body > div.menu:nth-of-type(2) > div', 'body > div:nth-of-type(3)'];
    assert.deepEqual(reportedBy(31), shown);
    assert.deepEqual(reportedBy(32), shown);
  });
});

describe('the anti-flicker root does not hide the page', () => {
  it('still reports controls under <body style="display:none">', () => {
    // Sites use `<body style="display:none">` and `<html style="display:none">` against flicker,
    // and their JavaScript removes it on load. If the root counted as hidden, each element-level
    // rule would be inapplicable, which reads as "no controls".
    for (const root of ['body', 'html']) {
      const dom = new JSDOM(
        `<!doctype html><html${root === 'html' ? ' style="display:none"' : ''}><body${root === 'body' ? ' style="display:none"' : ''}>` +
          '<div onclick="go()">Buy now</div><a href="/x">click here</a></body></html>',
      );
      try {
        const results = scanDom(dom.window.document);
        assert.equal(violated(results, 'nonsemantic-control'), true, root);
        assert.equal(violated(results, 'ambiguous-control-name'), true, root);
      } finally {
        dom.window.close();
      }
    }
  });
});

describe('a scan reads the page again', () => {
  // The rules keep answers about ancestors and descendants while one scan
  // runs. A page changes between two scans, so no answer may reach the next.
  function eachFinding(doc: Document, rule: string): string[] {
    const results = scanDom(doc, { rules: [rule] });
    return [...results.violations, ...results.incomplete, ...results.passes]
      .flatMap((finding) => finding.nodes)
      .map((node) => `${node.target.join(' ')} ${JSON.stringify(node.data)}`);
  }

  function withPage(body: string, work: (doc: Document) => void): void {
    const dom = new JSDOM(`<!doctype html><html lang="en"><body>${body}</body></html>`, {
      pretendToBeVisual: true,
    });
    try {
      work(dom.window.document);
    } finally {
      dom.window.close();
    }
  }

  it('after an ancestor became a control, and after it stopped', () => {
    withPage('<div id="wrap"><span onclick="buy()">Buy</span></div>', (doc) => {
      const wrap = doc.querySelector('#wrap');
      assert.ok(wrap !== null);
      assert.equal(eachFinding(doc, 'nonsemantic-control').length, 1);
      wrap.setAttribute('role', 'button');
      assert.deepEqual(eachFinding(doc, 'nonsemantic-control'), []);
      wrap.removeAttribute('role');
      assert.equal(eachFinding(doc, 'nonsemantic-control').length, 1);
    });
  });

  it('after a stylesheet gave an element a pointer cursor', () => {
    withPage('<div class="card">Open</div>', (doc) => {
      assert.deepEqual(eachFinding(doc, 'nonsemantic-control'), []);
      const style = doc.createElement('style');
      style.textContent = '.card { cursor: pointer }';
      doc.head.append(style);
      assert.deepEqual(eachFinding(doc, 'nonsemantic-control'), [
        'div.card {"name":"Open","via":"cursor-pointer","wrapsControl":false}',
      ]);
      style.remove();
      assert.deepEqual(eachFinding(doc, 'nonsemantic-control'), []);
    });
  });

  it('after a control appeared in an element with a handler', () => {
    withPage('<div onclick="open()"><p>Chair</p></div>', (doc) => {
      const wrapsControl = (): boolean =>
        eachFinding(doc, 'nonsemantic-control').join().includes('"wrapsControl":true');
      assert.equal(wrapsControl(), false);
      doc.querySelector('p')?.insertAdjacentHTML('afterend', '<a href="/chair">Chair</a>');
      assert.equal(wrapsControl(), true);
      doc.querySelector('a')?.remove();
      assert.equal(wrapsControl(), false);
    });
  });

  it('after a form got its third identity field, and after a field moved into it', () => {
    withPage(
      '<form><input name="email"><input name="phone"></form><input id="out" name="postcode">',
      (doc) => {
        const inCheckoutForm = (): number =>
          eachFinding(doc, 'input-missing-autocomplete').filter((finding) =>
            finding.includes('"inCheckoutForm":true'),
          ).length;
        const form = doc.querySelector('form');
        const outside = doc.querySelector('#out');
        assert.ok(form !== null && outside !== null);
        assert.equal(inCheckoutForm(), 0);
        form.insertAdjacentHTML('beforeend', '<input name="first_name">');
        assert.equal(inCheckoutForm(), 3);
        form.append(outside);
        assert.equal(inCheckoutForm(), 4);
      },
    );
  });
});
