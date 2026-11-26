#!/usr/bin/env node
/**
 * Bring your own browser: let Honeyguide see WebMCP tools that a page registers
 * at runtime.
 *
 *   npm i -D playwright && npx playwright install chromium
 *   node examples/webmcp-probe.js https://example.com
 *
 * Honeyguide never launches a browser itself; that is what keeps it a
 * zero-dependency library you can run anywhere. But a caller that already has
 * one can hand it over through opts.probePage, and the WebMCP signal will
 * report the real tools instead of disclaiming that it cannot see them.
 *
 * Note that document.modelContext only exists in a browser that ships WebMCP
 * (Chrome behind the origin trial or the matching flag). Elsewhere this hook
 * correctly reports no tools.
 */
import { chromium } from 'playwright';
import { checkReadiness } from '../dist/readiness/index.js';

const site = process.argv[2];
if (!site) {
  console.error('usage: node examples/webmcp-probe.js <url>');
  process.exit(1);
}

const browser = await chromium.launch();

/** @type {(url: string) => Promise<{tools?: {name?: string, description?: string}[]}>} */
const probePage = async (url) => {
  const page = await browser.newPage();
  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
    // Give a late-loading bundle a moment to register its tools.
    await page.waitForTimeout(1000);
    const tools = await page.evaluate(async () => {
      // The spec lists tools with getTools(). Earlier Chrome builds had
      // listTools() on modelContext or on navigator.modelContextTesting.
      const mc = globalThis.document?.modelContext || globalThis.navigator?.modelContext;
      const testing = globalThis.navigator?.modelContextTesting;
      const candidates = [
        [mc, 'getTools'],
        [mc, 'listTools'],
        [testing, 'listTools'],
      ];
      const found = candidates.find(([owner, method]) => typeof owner?.[method] === 'function');
      if (!found) return [];
      const [owner, method] = found;
      const listed = await owner[method]();
      // From Chrome 160, each entry is a Tool object, not a plain dictionary.
      // Copy the fields: JSON.stringify of a Tool gives {}.
      return Array.from(listed || [], (t) => ({ name: t.name, description: t.description }));
    });
    return { tools };
  } finally {
    await page.close();
  }
};

const report = await checkReadiness(site, { probePage });
await browser.close();

const webmcp = report.buckets.emerging.signals.find((s) => s.id === 'webmcp');
console.log(`\n${report.site}  ${report.score}/100 (${report.label})`);
console.log(webmcp ? `WebMCP: ${webmcp.evidence}` : 'WebMCP: nothing detected');
