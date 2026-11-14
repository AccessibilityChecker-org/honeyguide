/**
 * Scan each site of the site list, and print each result that is not equal to
 * the saved result in `test/fixtures/site-list/expected.json`.
 *
 * The command sends requests to real sites, one site at a time, with a pause
 * between two sites. A real site changes, so a difference is not always a
 * fault of the scanner: compare each difference with the site before you save.
 *
 * Usage: npm run scan:sites -- [--only=<name>] [--update]
 *   --only=<name>   scan one site of the list
 *   --update        save the results of this run as the expected results
 * The full report of each site goes to `validation/site-list/<name>.json`.
 * The exit code is 1 when a result changed, and 0 when no result changed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { checkReadiness } from '../src/readiness/index.js';
import { differences, resultOfError, resultOfReport } from './site-list.js';
import type { Site, SiteResult, SiteResults } from './site-list.js';

/** The compiled file runs from `build/tools/`, two levels below the repository. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LIST_DIR = path.join(REPO_ROOT, 'test/fixtures/site-list');
const EXPECTED_PATH = path.join(LIST_DIR, 'expected.json');
const REPORT_DIR = path.join(REPO_ROOT, 'validation/site-list');
/** The pause keeps the load on the network of the user and on shared hosts low. */
const PAUSE_MS = 8_000;
const DIFFERENCE_EXIT_CODE = 1;
const USAGE_EXIT_CODE = 2;

const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'));

const writeJson = (file: string, value: unknown): void => {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

const scanSite = async (site: Site): Promise<SiteResult> => {
  try {
    const report = await checkReadiness(site.url);
    writeJson(path.join(REPORT_DIR, `${site.name}.json`), report);
    return resultOfReport(report);
  } catch (error) {
    const result = resultOfError(error);
    if (result === null) throw error;
    return result;
  }
};

const selectSites = (sites: readonly Site[], only: string | undefined): readonly Site[] => {
  if (only === undefined) return sites;
  const selected = sites.filter((site) => site.name === only);
  if (selected.length === 0) {
    console.error(`no site with the name "${only}" in the site list`);
    process.exit(USAGE_EXIT_CODE);
  }
  return selected;
};

/** Scan the sites in sequence, and print the differences of each site. */
const scanSites = async (
  sites: readonly Site[],
  expected: SiteResults,
): Promise<{ readonly results: SiteResults; readonly changed: number }> => {
  const results: Record<string, SiteResult> = {};
  let changed = 0;
  for (const [index, site] of sites.entries()) {
    if (index > 0) await sleep(PAUSE_MS);
    const result = await scanSite(site);
    results[site.name] = result;
    const lines = differences(expected[site.name], result);
    if (lines.length > 0) changed += 1;
    console.log(`${site.name} (${site.url}): ${lines.length === 0 ? 'no change' : ''}`);
    for (const line of lines) console.log(`  ${line}`);
  }
  return { results, changed };
};

const main = async (argv: readonly string[]): Promise<void> => {
  const only = argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length);
  const sites = selectSites(readJson(path.join(LIST_DIR, 'sites.json')) as Site[], only);
  const expected = fs.existsSync(EXPECTED_PATH) ? (readJson(EXPECTED_PATH) as SiteResults) : {};
  fs.mkdirSync(REPORT_DIR, { recursive: true });

  const { results, changed } = await scanSites(sites, expected);
  console.log(`\n${changed} of ${sites.length} sites changed. Reports: ${REPORT_DIR}`);
  if (argv.includes('--update')) {
    writeJson(EXPECTED_PATH, { ...expected, ...results });
    console.log(`Saved the results to ${EXPECTED_PATH}`);
    return;
  }
  if (changed > 0) process.exitCode = DIFFERENCE_EXIT_CODE;
};

await main(process.argv.slice(2));
