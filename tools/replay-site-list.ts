/**
 * Scan the recorded responses of each site of the site list, and print each
 * result that is not equal to the saved result. The command sends no request.
 *
 * Usage: npm run replay:sites -- [--only=<name>] [--update]
 *   --update   save the results of this run, after a change to a check
 * The exit code is 1 when a result changed, and 0 when no result changed.
 */
import { differences } from './site-list.js';
import type { SiteResult } from './site-list.js';
import { readExpected, readRecording, selectSites, writeExpected } from './site-list-files.js';
import { replaySite } from './site-recording.js';

const DIFFERENCE_EXIT_CODE = 1;

const describe = (result: SiteResult): string =>
  'score' in result ? `${result.score} (${result.tier})` : result.error;

const main = async (argv: readonly string[]): Promise<void> => {
  const sites = selectSites(argv);
  const expected = readExpected();
  const results: Record<string, SiteResult> = {};
  let changed = 0;
  for (const site of sites) {
    const result = await replaySite(readRecording(site.name));
    results[site.name] = result;
    const lines = differences(expected[site.name], result);
    if (lines.length > 0) changed += 1;
    console.log(`${site.name}: ${lines.length === 0 ? describe(result) : 'changed'}`);
    for (const line of lines) console.log(`  ${line}`);
  }
  console.log(`\n${changed} of ${sites.length} sites changed.`);
  if (argv.includes('--update')) {
    writeExpected({ ...expected, ...results });
    console.log('Saved the results of this run.');
    return;
  }
  if (changed > 0) process.exitCode = DIFFERENCE_EXIT_CODE;
};

await main(process.argv.slice(2));
