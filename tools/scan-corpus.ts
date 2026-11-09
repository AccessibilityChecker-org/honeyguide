/**
 * Scan a corpus of real store homepages with Honeyguide and report barrier prevalence +
 * a precision audit. This is how we (a) validate Honeyguide's rules don't misfire at scale
 * and (b) produce a launch-grade stat ("Honeyguide scanned N real stores; X% have …").
 *
 * Fetch-only (no browser): it reads the raw served HTML: exactly what a fetch-agent
 * sees: with a browser-like UA. JS-rendered stores will surface via the
 * client-rendered-shell rule, which is itself signal.
 *
 * Usage: npm run scan:corpus -- <sites.(csv|txt)> [--concurrency=8]
 * (`npm run tools:build` compiles this file to `build/tools/`.)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { JSDOM, VirtualConsole } from 'jsdom';

import { meta, scan } from '../src/index.js';

/** The compiled file runs from `build/tools/`, two levels below the repository. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.resolve(REPO_ROOT, 'validation');
const DEFAULT_CONCURRENCY = 8;
const FETCH_TIMEOUT_MS = 15_000;
/** A rule that averages this many findings per firing site probably over-fires. */
const RED_FLAG_AVERAGE = 40;
const PERCENT = 100;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const silent = new VirtualConsole();

type Counts = Record<string, number>;

interface FetchResult {
  readonly status: number;
  readonly html: string | null;
  readonly error?: string;
}

type SiteResult =
  | { readonly site: string; readonly status: number; readonly fetched: false; error?: string }
  | { readonly site: string; readonly status: number; readonly fetched: true; scanError: string }
  | { readonly site: string; readonly status: number; readonly fetched: true; byRule: Counts };

interface Prevalence {
  readonly sitesFiring: number;
  readonly pctSites: number;
  readonly totalNodes: number;
  readonly maxPerSite: number;
  readonly avgPerFiringSite: number;
}

interface Summary {
  readonly corpus: string;
  readonly sitesListed: number;
  readonly fetched: number;
  readonly fetchBlocked: number;
  readonly prevalence: Record<string, Prevalence>;
  readonly precisionRedFlags: readonly string[];
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const parseConcurrency = (argv: readonly string[]): number => {
  const value = argv.find((arg) => arg.startsWith('--concurrency='))?.split('=')[1];
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_CONCURRENCY;
};

/** The site list: the first column of a CSV (header skipped) or one URL per line. */
const readSites = (listPath: string): string[] => {
  const lines = fs.readFileSync(listPath, 'utf8').trim().split('\n');
  const urls = lines
    .map((line) => (line.split(',')[0] ?? '').trim())
    .filter((url) => /^https?:\/\//.test(url));
  return [...new Set(urls)];
};

const fetchHtml = async (url: string): Promise<FetchResult> => {
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': UA, accept: 'text/html' },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return { status: response.status, html: null };
    return { status: response.status, html: await response.text() };
  } catch (error) {
    return { status: 0, html: null, error: errorMessage(error) };
  }
};

const honeyguideOn = (html: string): Counts => {
  const dom = new JSDOM(html, { virtualConsole: silent });
  try {
    const results = scan(dom.window.document);
    const byRule: Counts = {};
    for (const finding of [...results.violations, ...results.incomplete]) {
      byRule[finding.id] = (byRule[finding.id] ?? 0) + finding.nodes.length;
    }
    return byRule;
  } finally {
    dom.window.close();
  }
};

const scanSite = async (site: string): Promise<SiteResult> => {
  const { status, html, error } = await fetchHtml(site);
  if (html === null) {
    process.stdout.write('·');
    return error === undefined
      ? { site, status, fetched: false }
      : { site, status, fetched: false, error };
  }
  try {
    const byRule = honeyguideOn(html);
    process.stdout.write('.');
    return { site, status, fetched: true, byRule };
  } catch (scanError) {
    process.stdout.write('x');
    return { site, status, fetched: true, scanError: errorMessage(scanError) };
  }
};

const scanSites = async (sites: readonly string[], concurrency: number): Promise<SiteResult[]> => {
  const results: SiteResult[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < sites.length) {
      const site = sites[next];
      next += 1;
      if (site !== undefined) results.push(await scanSite(site));
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  process.stdout.write('\n');
  return results;
};

const prevalenceOf = (id: string, scanned: readonly Counts[]): Prevalence => {
  const counts = scanned.map((byRule) => byRule[id] ?? 0).filter((count) => count > 0);
  const totalNodes = counts.reduce((total, count) => total + count, 0);
  return {
    sitesFiring: counts.length,
    pctSites: scanned.length > 0 ? Math.round((counts.length / scanned.length) * PERCENT) : 0,
    totalNodes,
    maxPerSite: Math.max(0, ...counts),
    avgPerFiringSite: counts.length > 0 ? Math.round(totalNodes / counts.length) : 0,
  };
};

const summarize = (
  listPath: string,
  sites: readonly string[],
  results: readonly SiteResult[],
): Summary => {
  const scanned = results.flatMap((result) => ('byRule' in result ? [result.byRule] : []));
  const prevalence: Record<string, Prevalence> = {};
  for (const rule of meta) prevalence[rule.id] = prevalenceOf(rule.id, scanned);
  return {
    corpus: path.basename(listPath),
    sitesListed: sites.length,
    fetched: scanned.length,
    fetchBlocked: results.filter((result) => !result.fetched).length,
    prevalence,
    precisionRedFlags: meta
      .map((rule) => rule.id)
      .filter((id) => (prevalence[id]?.avgPerFiringSite ?? 0) >= RED_FLAG_AVERAGE),
  };
};

const pctOf = (summary: Summary, id: string): number => summary.prevalence[id]?.pctSites ?? 0;

const byPrevalence = (summary: Summary): string[] =>
  meta.map((rule) => rule.id).sort((left, right) => pctOf(summary, right) - pctOf(summary, left));

const printSummary = (summary: Summary): void => {
  console.log(
    `\nHoneyguide corpus scan. ${summary.fetched}/${summary.sitesListed} stores fetched (${summary.fetchBlocked} blocked fetch)`,
  );
  for (const id of byPrevalence(summary)) {
    const entry = summary.prevalence[id];
    if (!entry) continue;
    console.log(
      `  ${entry.pctSites.toString().padStart(3)}%  ${id.padEnd(34)} avg ${String(entry.avgPerFiringSite).padStart(3)}/site  max ${entry.maxPerSite}`,
    );
  }
  if (summary.precisionRedFlags.length > 0) {
    console.log(
      `\n  ⚠ precision red flags (avg ≥40 findings/site: investigate): ${summary.precisionRedFlags.join(', ')}`,
    );
  } else {
    console.log(
      '\n  ✓ no rule shows runaway per-site counts (a heuristic, not a measured precision)',
    );
  }
  console.log(`  report: ${path.join(OUT, 'corpus-scan.md')}`);
};

const renderMd = (summary: Summary): string => {
  const rows = byPrevalence(summary)
    .map((id) => {
      const entry = summary.prevalence[id];
      const impact = meta.find((rule) => rule.id === id)?.agentImpact ?? '';
      return `| \`${id}\` | ${impact} | ${entry?.pctSites ?? 0}% | ${entry?.avgPerFiringSite ?? 0} | ${entry?.maxPerSite ?? 0} |`;
    })
    .join('\n');
  const overFiring =
    summary.precisionRedFlags.length > 0
      ? `⚠ Rules averaging ≥40 findings/store (likely over-firing: investigate): **${summary.precisionRedFlags.join(', ')}**`
      : '✓ No rule shows runaway per-store counts. This is a heuristic for over-firing, not a precision measurement: nothing here is labelled, so it says nothing about how many findings are correct.';
  return `# Honeyguide corpus scan. ${summary.corpus}

Honeyguide run over **${summary.fetched} real store homepages** (${summary.fetchBlocked} blocked the fetch-agent).
Raw served HTML (a fetch-agent's view), scanned statically.

## Barrier prevalence
| Rule | Agent impact | % of stores | avg findings / firing store | max |
|---|---|---|---|---|
${rows}

## Over-firing check
${overFiring}

_Fetch-only view: JS-rendered stores surface via \`honeyguide-client-rendered-shell\`. A browser-rendered pass would deepen coverage of product/checkout pages._
`;
};

const main = async (argv: readonly string[]): Promise<void> => {
  const listPath = argv[0];
  if (listPath === undefined || listPath.startsWith('--')) {
    console.error('usage: npm run scan:corpus -- <sites.csv|txt> [--concurrency=8]');
    process.exit(1);
  }
  const sites = readSites(listPath);
  const results = await scanSites(sites, parseConcurrency(argv));
  const summary = summarize(listPath, sites, results);
  if (summary.fetched === 0) {
    console.error(
      'No pages were scanned, so there is nothing to report on. Check the corpus list and the network.',
    );
    process.exit(1);
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(
    path.join(OUT, 'corpus-scan.json'),
    JSON.stringify({ summary, results }, null, 2),
  );
  fs.writeFileSync(path.join(OUT, 'corpus-scan.md'), renderMd(summary));
  printSummary(summary);
};

await main(process.argv.slice(2));
