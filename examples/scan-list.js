#!/usr/bin/env node
/**
 * Scan a newline-separated list of sites, one at a time, and print CSV.
 *
 *   npm run build
 *   npm run example:list -- sites.txt
 */
import { readFile } from 'node:fs/promises';
import { checkReadiness } from 'honeyguide/readiness';

const inputPath = process.argv[2];

if (!inputPath) {
  console.error('usage: npm run example:list -- <file>');
  process.exitCode = 1;
} else {
  const input = await readFile(inputPath, 'utf8');
  const sites = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  console.log('site,score,tier,failed_checks');

  // Keep scans sequential so a large list does not send a burst of requests.
  for (const site of sites) {
    try {
      const report = await checkReadiness(site);
      const failedChecks = report.checks
        .filter((check) => check.status === 'fail')
        .map((check) => check.id)
        .join('|');

      console.log(
        [site, report.score, report.tier, failedChecks].map(csv).join(','),
      );
    } catch (error) {
      console.log([site, '', '', getErrorCode(error)].map(csv).join(','));
    }
  }
}

function csv(value) {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function getErrorCode(error) {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return 'UNKNOWN_ERROR';
}
