#!/usr/bin/env node
/**
 * Scan a corpus of real store homepages with Honeyguide and report barrier prevalence +
 * a precision audit. This is how we (a) validate Honeyguide's rules don't misfire at scale
 * and (b) produce a launch-grade stat ("Honeyguide scanned N real stores; X% have …").
 *
 * Fetch-only (no browser): it reads the raw served HTML: exactly what a fetch-agent
 * sees: with a browser-like UA. JS-rendered stores will surface via the
 * client-rendered-shell rule, which is itself signal.
 *
 * Usage: node scripts/scan-corpus.js <sites.(csv|txt)> [--concurrency 8]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';
import { scanDom, meta } from '../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const listPath = process.argv[2];
if (!listPath) {
  console.error('usage: node scripts/scan-corpus.js <sites.csv|txt>');
  process.exit(1);
}
const CONC = Number(process.argv.find((a) => a.startsWith('--concurrency='))?.split('=')[1] || 8);
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const silent = new VirtualConsole();
const OUT = path.resolve(here, '../validation');
fs.mkdirSync(OUT, { recursive: true });

// site list: first column of a CSV (skip header) or one-URL-per-line txt
const raw = fs.readFileSync(listPath, 'utf8').trim().split('\n');
const sites = [
  ...new Set(raw.map((l) => l.split(',')[0].trim()).filter((u) => /^https?:\/\//.test(u))),
];

async function fetchHtml(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(url, {
      headers: { 'user-agent': UA, accept: 'text/html' },
      redirect: 'follow',
      signal: ctrl.signal,
    });
    if (!r.ok) return { status: r.status, html: null };
    return { status: r.status, html: await r.text() };
  } catch (e) {
    return { status: 0, html: null, error: e.message };
  } finally {
    clearTimeout(t);
  }
}

function honeyguideOn(html) {
  const dom = new JSDOM(html, { virtualConsole: silent });
  try {
    const r = scanDom(dom.window.document);
    const byRule = {};
    for (const b of ['violations', 'incomplete']) {
      for (const f of r[b]) byRule[f.id] = (byRule[f.id] || 0) + f.nodes.length;
    }
    return byRule;
  } finally {
    dom.window.close();
  }
}

const results = [];
let i = 0;
async function worker() {
  while (i < sites.length) {
    const site = sites[i++];
    const { status, html, error } = await fetchHtml(site);
    if (!html) {
      results.push({ site, status, fetched: false, error });
      process.stdout.write('·');
      continue;
    }
    let byRule = {};
    try {
      byRule = honeyguideOn(html);
    } catch (e) {
      results.push({ site, status, fetched: true, scanError: e.message });
      process.stdout.write('x');
      continue;
    }
    results.push({ site, status, fetched: true, byRule });
    process.stdout.write('.');
  }
}
await Promise.all(Array.from({ length: CONC }, worker));
process.stdout.write('\n');

// ---- aggregate ----
const scanned = results.filter((r) => r.fetched && r.byRule);
const ruleIds = meta.map((m) => m.id);
const prevalence = {}; // ruleId -> { sites: n, totalNodes, maxPerSite, avgPerFiringSite }
for (const id of ruleIds) {
  const firing = scanned.filter((r) => r.byRule[id]);
  const totalNodes = firing.reduce((a, r) => a + r.byRule[id], 0);
  const maxPerSite = firing.reduce((a, r) => Math.max(a, r.byRule[id]), 0);
  prevalence[id] = {
    sitesFiring: firing.length,
    pctSites: scanned.length ? Math.round((firing.length / scanned.length) * 100) : 0,
    totalNodes,
    maxPerSite,
    avgPerFiringSite: firing.length ? Math.round(totalNodes / firing.length) : 0,
  };
}
// precision red flags: a rule averaging a huge number of findings per site is suspect
const redFlags = ruleIds.filter((id) => prevalence[id].avgPerFiringSite >= 40);

const summary = {
  corpus: path.basename(listPath),
  sitesListed: sites.length,
  fetched: scanned.length,
  fetchBlocked: results.filter((r) => !r.fetched).length,
  prevalence,
  precisionRedFlags: redFlags,
};
if (scanned.length === 0) {
  console.error(
    'No pages were scanned, so there is nothing to report on. Check the corpus list and the network.',
  );
  process.exit(1);
}
fs.writeFileSync(path.join(OUT, 'corpus-scan.json'), JSON.stringify({ summary, results }, null, 2));
fs.writeFileSync(path.join(OUT, 'corpus-scan.md'), renderMd(summary));

console.log(
  `\nHoneyguide corpus scan. ${scanned.length}/${sites.length} stores fetched (${summary.fetchBlocked} blocked fetch)`,
);
for (const id of ruleIds.sort((a, b) => prevalence[b].pctSites - prevalence[a].pctSites)) {
  const p = prevalence[id];
  console.log(
    `  ${p.pctSites.toString().padStart(3)}%  ${id.padEnd(34)} avg ${String(p.avgPerFiringSite).padStart(3)}/site  max ${p.maxPerSite}`,
  );
}
if (redFlags.length)
  console.log(
    `\n  ⚠ precision red flags (avg ≥40 findings/site: investigate): ${redFlags.join(', ')}`,
  );
else
  console.log(
    '\n  ✓ no rule shows runaway per-site counts (a heuristic, not a measured precision)',
  );
console.log(`  report: ${path.join(OUT, 'corpus-scan.md')}`);

function renderMd(s) {
  const rows = meta
    .sort((a, b) => s.prevalence[b.id].pctSites - s.prevalence[a.id].pctSites)
    .map((m) => {
      const p = s.prevalence[m.id];
      return `| \`${m.id}\` | ${m.agentImpact} | ${p.pctSites}% | ${p.avgPerFiringSite} | ${p.maxPerSite} |`;
    })
    .join('\n');
  return `# Honeyguide corpus scan. ${s.corpus}

Honeyguide run over **${s.fetched} real store homepages** (${s.fetchBlocked} blocked the fetch-agent).
Raw served HTML (a fetch-agent's view), scanned statically.

## Barrier prevalence
| Rule | Agent impact | % of stores | avg findings / firing store | max |
|---|---|---|---|---|
${rows}

## Over-firing check
${
  s.precisionRedFlags.length
    ? `⚠ Rules averaging ≥40 findings/store (likely over-firing: investigate): **${s.precisionRedFlags.join(', ')}**`
    : '✓ No rule shows runaway per-store counts. This is a heuristic for over-firing, not a precision measurement: nothing here is labelled, so it says nothing about how many findings are correct.'
}

_Fetch-only view: JS-rendered stores surface via \`honeyguide-client-rendered-shell\`. A browser-rendered pass would deepen coverage of product/checkout pages._
`;
}
