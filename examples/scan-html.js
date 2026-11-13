#!/usr/bin/env node
/**
 * Minimal Node example: scan an HTML string for agent-accessibility barriers using
 * jsdom (no browser needed). Great for CI and unit tests.
 *
 *   node examples/scan-html.js
 */
import { JSDOM } from 'jsdom';
import { scanDom } from '../dist/index.js';

const html = `
  <header>
    <div onclick="openMenu()">Products</div>            <!-- non-semantic control -->
    <a href="/cart">click here</a>                       <!-- ambiguous name -->
  </header>
  <form>
    <label>Email <input name="email" type="email"></label> <!-- no autocomplete -->
    <button aria-haspopup="true">Country</button>          <!-- missing aria-expanded -->
  </form>
`;

const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);

// Honeyguide's core is standalone and synchronous: just hand it the document.
const results = scanDom(dom.window.document);

console.log(
  `Honeyguide found ${results.honeyguide.violationCount} violation(s), worst impact: ${results.honeyguide.worstAgentImpact}\n`,
);
for (const v of results.violations) {
  console.log(`  [${v.honeyguide.agentImpact}] ${v.id} (${v.nodes.length})`);
  console.log(`     ${v.honeyguide.rationale}`);
  console.log(`     fix: ${v.honeyguide.remediation}\n`);
}
dom.window.close();
