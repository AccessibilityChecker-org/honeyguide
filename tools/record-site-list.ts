/**
 * Record the HTTP responses of each site of the site list, and save the result
 * of a scan of the recorded responses.
 *
 * The command sends requests to real sites, one site at a time, with a pause
 * between two sites. It removes personal data, cookies and tokens before it
 * writes a file (see `site-sanitise.ts`). It then scans the recording, and
 * prints each result that is not equal to the result of the scan of the site.
 *
 * Usage: npm run record:sites -- [--only=<name>]
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { checkReadiness } from '../src/readiness/index.js';
import { differences, resultOf } from './site-list.js';
import type { SiteResult } from './site-list.js';
import { readExpected, selectSites, writeExpected, writeRecording } from './site-list-files.js';
import { recordingFetch, replaySite } from './site-recording.js';
import type { RawExchange } from './site-recording.js';
import { sanitiseRecording } from './site-sanitise.js';

/** The pause keeps the load on the network of the user and on shared hosts low. */
const PAUSE_MS = 8_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** The copy of a body must not stop when the scanner has read enough of it, so the request has its own time limit. */
const send = (url: string, init: RequestInit): Promise<Response> =>
  fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

const main = async (argv: readonly string[]): Promise<void> => {
  const sites = selectSites(argv);
  const results: Record<string, SiteResult> = {};
  for (const [index, site] of sites.entries()) {
    if (index > 0) await sleep(PAUSE_MS);
    const recorded: Promise<RawExchange>[] = [];
    const live = await resultOf(() =>
      checkReadiness(site.url, { fetch: recordingFetch(send, recorded) }),
    );
    const recording = sanitiseRecording(site.url, await Promise.all(recorded));
    writeRecording(site.name, recording);
    const replayed = await replaySite(recording);
    results[site.name] = replayed;
    const lines = differences(live, replayed);
    const size = Math.round(JSON.stringify(recording).length / 1024);
    console.log(`${site.name}: ${recording.exchanges.length} responses, ${size} kB`);
    for (const line of lines) console.log(`  the recording differs from the site: ${line}`);
  }
  writeExpected({ ...readExpected(), ...results });
};

await main(process.argv.slice(2));
