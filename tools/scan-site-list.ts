/**
 * Scan each site of the site list, and print each result that is not equal to
 * the saved result in `test/fixtures/site-list/expected.json`.
 *
 * The command sends requests to real sites, one site at a time, with a pause
 * between two sites. A real site changes, so a difference is not always a
 * fault of the scanner: compare each difference with the site. To save the
 * new responses and their results, run `npm run record:sites`.
 *
 * Usage: npm run scan:sites -- [--only=<name>]
 * The full report of each site goes to `validation/site-list/<name>.json`.
 * The exit code is 1 when a result changed, and 0 when no result changed.
 */
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { checkReadiness } from '../src/readiness/index.js';
import { differences, resultOf } from './site-list.js';
import type { Site, SiteResult } from './site-list.js';
import { REPO_ROOT, readExpected, selectSites, writeJson } from './site-list-files.js';

const REPORT_DIR = path.join(REPO_ROOT, 'validation/site-list');
/** The pause keeps the load on the network of the user and on shared hosts low. */
const PAUSE_MS = 8_000;
const DIFFERENCE_EXIT_CODE = 1;

const scanSite = (site: Site): Promise<SiteResult> =>
  resultOf(async () => {
    const report = await checkReadiness(site.url);
    writeJson(path.join(REPORT_DIR, `${site.name}.json`), report);
    return report;
  });

const main = async (argv: readonly string[]): Promise<void> => {
  const sites = selectSites(argv);
  const expected = readExpected();
  let changed = 0;
  for (const [index, site] of sites.entries()) {
    if (index > 0) await sleep(PAUSE_MS);
    const lines = differences(expected[site.name], await scanSite(site));
    if (lines.length > 0) changed += 1;
    console.log(`${site.name} (${site.url}): ${lines.length === 0 ? 'no change' : ''}`);
    for (const line of lines) console.log(`  ${line}`);
  }
  console.log(`\n${changed} of ${sites.length} sites changed. Reports: ${REPORT_DIR}`);
  if (changed > 0) process.exitCode = DIFFERENCE_EXIT_CODE;
};

await main(process.argv.slice(2));
