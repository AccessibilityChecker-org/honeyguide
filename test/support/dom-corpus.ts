/**
 * Documents for the DOM scan: written cases and seeded cases.
 *
 * The written cases hold the constructs that decide a DOM rule: a control
 * around an element, a cursor from a stylesheet, labels, same-tag siblings and
 * hidden subtrees. The seeded cases mix the same constructs in random trees,
 * from a fixed seed, so each run reads the same documents.
 */

export interface CorpusDocument {
  readonly what: string;
  /** Markup for the inside of `<body>`. */
  readonly body: string;
  /** True for a random tree from a fixed seed. */
  readonly seeded: boolean;
}

const STYLES: readonly string[] = [
  '',
  '<style>.card { cursor: pointer } .menu { display: none }</style>',
  '<style>#go, .tile > span { cursor: pointer } .ghost { visibility: hidden }</style>',
  '<style>@media screen { .card { cursor: pointer } } @media print { .tile { cursor: pointer } }</style>',
  '<style>.card { cursor: pointer } .card { cursor: unset } .tile { cursor: POINTER }</style>',
  '<style>div:empty { cursor: pointer } .tile:not(.card) p { cursor: pointer } :bad( { cursor: pointer }</style>',
  '<style>* { cursor: default } .card { cursor: pointer } section .tile { cursor: help }</style>',
];

const LEAVES: readonly string[] = [
  'Buy now',
  '<span>Item</span>',
  '<a href="/p">read more</a>',
  '<a>no target</a>',
  '<button>Add</button>',
  '<button>click here</button>',
  '<img src="a.png" alt="A chair">',
  '<img src="a.png">',
  '<input name="email" placeholder="Email">',
  '<input name="first_name"><input name="last_name">',
  '<input type="submit" value="Go">',
  '<label for="zip">Postal code</label><input id="zip">',
  '<label>Phone <input name="tel"></label>',
  '<select name="country"><option>NL</option></select>',
  '<p class="tile">Details</p>',
  '<i class="card" title="Close"></i>',
  '<span class="card">Open</span>',
  '<span style="cursor: pointer">Inline pointer</span>',
  '<td onclick="pick()">Cell</td>',
  '<svg class="card"><title>Chart</title></svg>',
  '<canvas></canvas>',
  '<li draggable="true">Drag</li>',
  '<button aria-haspopup="true">Menu</button>',
  '<map name="m"><area href="/a" alt="Area" shape="default"></map>',
];

const WRAPPERS: readonly (readonly [string, string])[] = [
  ['<div>', '</div>'],
  ['<div class="card">', '</div>'],
  ['<div class="tile">', '</div>'],
  ['<div class="menu">', '</div>'],
  ['<div class="ghost">', '</div>'],
  ['<div onclick="go()">', '</div>'],
  ['<div onclick="go()" role="button">', '</div>'],
  ['<div tabindex="0" onclick="go()">', '</div>'],
  ['<section id="go">', '</section>'],
  ['<article hidden>', '</article>'],
  ['<a href="/wrap">', '</a>'],
  ['<button>', '</button>'],
  ['<label>', '</label>'],
  ['<form>', '</form>'],
  ['<ul><li>', '</li></ul>'],
  ['<span role="link">', '</span>'],
  ['<div aria-hidden="true">', '</div>'],
  ['<p style="cursor: pointer; color: red">', '</p>'],
];

/** A small seeded generator (mulberry32), so the corpus is the same on each run. */
function seeded(seed: number): () => number {
  let state = seed;
  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)] as T;
}

const MAX_TREE_DEPTH = 5;
const MAX_CHILDREN = 4;

function tree(random: () => number, depth: number): string {
  if (depth >= MAX_TREE_DEPTH || random() < 0.3) return pick(LEAVES, random);
  const [open, close] = pick(WRAPPERS, random);
  const children = 1 + Math.floor(random() * MAX_CHILDREN);
  let inner = '';
  for (let child = 0; child < children; child += 1) inner += tree(random, depth + 1);
  return `${open}${inner}${close}`;
}

const SEEDED_COUNT = 60;

function seededDocuments(): CorpusDocument[] {
  return Array.from({ length: SEEDED_COUNT }, (_unused, index) => {
    const random = seeded(index + 1);
    const style = pick(STYLES, random);
    return {
      what: `seeded tree ${index + 1}`,
      seeded: true,
      body: `${style}${tree(random, 0)}${tree(random, 0)}${tree(random, 0)}`,
    };
  });
}

const CHAIN_DEPTH = 40;
const HANDLER_INTERVAL = 5;

function handlerChain(): string {
  let open = '';
  for (let level = 0; level < CHAIN_DEPTH; level += 1) {
    open += level % HANDLER_INTERVAL === 0 ? '<div onclick="x()"><span>t</span>' : '<div>';
  }
  return `${open}<a href="/x">read more</a>${'</div>'.repeat(CHAIN_DEPTH)}`;
}

const WRITTEN: readonly Omit<CorpusDocument, 'seeded'>[] = [
  {
    what: 'a handler in each kind of control, and next to it',
    body: `<a href="/a"><div onclick="x()">in a link</div></a>
      <a><div onclick="x()">in an anchor without href</div></a>
      <button><span onclick="x()">in a button</span></button>
      <div role="BUTTON "><p onclick="x()">in a role</p></div>
      <label><span onclick="x()">in a label</span></label>
      <details><summary><i onclick="x()">in a summary</i></summary></details>
      <div><div><div onclick="x()">beside them</div></div></div>
      <a href="/b"><span><b><a href="/c">link in a link</a></b></span></a>`,
  },
  {
    what: 'cursor from a class, an id, an inline style and an ancestor',
    body: `<style>.card { cursor: pointer } #one { cursor: pointer } @media screen { .wide { cursor: pointer } }</style>
      <div class="card">Open the card</div>
      <span id="one">Open one</span>
      <p class="wide">Open wide</p>
      <div class="card"><span>Child of a card</span><p>Second child</p></div>
      <span style="cursor: pointer">Inline</span>
      <div style="cursor: pointer"><i>Child of inline</i></div>
      <div class="card"></div>
      <div class="card"><b>1</b><b>2</b><b>3</b><b>4</b></div>
      <p class="card">${'A long name. '.repeat(8)}</p>
      <img class="card" src="a.png" alt="Zoom">
      <a href="/x" class="card"><span>In a link</span></a>`,
  },
  {
    what: 'a cursor rule that a later rule removes, and selectors with structure',
    body: `<style>.card { cursor: pointer } .card.off { cursor: unset } li:nth-of-type(2) { cursor: pointer }
        section > p { cursor: pointer } div:empty { cursor: pointer } ::bad:: { cursor: pointer }</style>
      <div class="card off">Removed</div>
      <ul><li>One</li><li>Two</li><li>Three</li></ul>
      <section><p>Direct child</p><div><p>Deeper child</p></div></section>
      <div></div>`,
  },
  {
    what: 'same-tag siblings, mixed siblings and duplicate ids',
    body: `<div><span onclick="x()">a</span><span onclick="x()">b</span><p onclick="x()">c</p><span onclick="x()">d</span></div>
      <div id="dup" onclick="x()">first</div><div id="dup" onclick="x()">second</div>
      <div id="1st"><p onclick="x()">digit id</p></div>
      <table><tbody><tr><td onclick="x()">1</td><td onclick="x()">2</td></tr><tr><td onclick="x()">3</td></tr></tbody></table>
      <main><article class="w-1/2 x"><i onclick="x()">class with a slash</i></article></main>`,
  },
  {
    what: 'the markup of a reported element',
    body: `<div onclick="x()" data-long="${'v'.repeat(90)}">text <b>and a child</b> and more text</div>
      <div onclick="x()">${'A long text without a child element. '.repeat(4)}</div>
      <div onclick="x()">${'8'.repeat(80)}</div><div onclick="x()">${'9'.repeat(81)}</div>
      <div onclick="x()">a &lt; b &amp; "c"</div>
      <span onclick="x()" title='say "hi"'></span>
      <img onclick="x()" src="a.png" alt="An image">
      <div onclick="x()">  spaced
        text  </div>`,
  },
  {
    what: 'names from text, alt, title, labels and aria',
    body: `<div onclick="x()"><div><div>   deep   text   </div></div></div>
      <div onclick="x()"><img src="a.png" alt="alt of an image"></div>
      <div onclick="x()" title="a title"></div>
      <div onclick="x()" aria-label="an aria label">other text</div>
      <span id="ref">referenced</span><div onclick="x()" aria-labelledby="ref">text</div>
      <label for="b1">Label for a button</label><button id="b1"></button>
      <label>Wrapped <button></button></label>
      <button><span>read</span><span>more</span></button>
      <button><span style="display: inline">read</span><span style="display: inline">more</span></button>
      <a href="/x"><span style="visibility: hidden">hidden</span> more</a>
      <a href="/y">…</a><a href="/z">→</a><input type="submit"><input type="button" value="OK">`,
  },
  {
    what: 'a checkout form with labels, and fields outside a form',
    body: `<form>
        <label for="e">E-mail</label><input id="e">
        <label>First name <input name="fn"></label>
        <label for="l">Last name</label><input id="l" autocomplete="family-name">
        <input name="phone" autocomplete="off"><input name="postcode" autocomplete="shipping postal-code">
        <select name="country"><option>NL</option></select><textarea name="street"></textarea>
        <input type="password" name="email2"><input type="search" name="city"><input name="company">
      </form>
      <input name="email" placeholder="Newsletter"><label for="x">City</label><input id="x">
      <form><input name="hotel_name"><input name="q"></form>`,
  },
  {
    what: 'hidden subtrees',
    body: `<style>.menu { display: none } .ghost { visibility: hidden }</style>
      <div hidden><div onclick="x()">hidden attribute</div></div>
      <div class="menu"><a href="/x">click here</a></div>
      <div class="ghost"><button>click here</button></div>
      <div aria-hidden="true"><span onclick="x()">aria hidden</span></div>
      <div style="display: none"><input name="email"></div>
      <div onclick="x()">visible</div>`,
  },
  {
    what: 'a chain of nested elements with handlers',
    body: handlerChain(),
  },
  {
    what: 'elements below a deep prefix',
    body: `${'<div>'.repeat(CHAIN_DEPTH)}<style>.card { cursor: pointer }</style>
      <div class="card">Card</div><span onclick="x()">Handler</span><a href="/x">here</a>
      <form><input name="email"><input name="phone"><input name="zip"></form>${'</div>'.repeat(CHAIN_DEPTH)}`,
  },
  {
    what: 'the other rules',
    body: `<div class="g-recaptcha" data-sitekey="k"></div><iframe title="captcha"></iframe>
      <canvas width="400" height="300"></canvas><canvas aria-label="Chart"></canvas>
      <button aria-haspopup="menu">Menu</button><div aria-haspopup="true" aria-expanded="false">Open</div>
      <li draggable="true">Drag</li><div onmouseover="show()">Hover</div>
      <div id="root"></div>`,
  },
];

export const DOM_CORPUS: readonly CorpusDocument[] = [
  ...WRITTEN.map((document) => ({ ...document, seeded: false })),
  ...seededDocuments(),
];
