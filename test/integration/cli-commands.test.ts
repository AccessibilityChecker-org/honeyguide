/**
 * The `explain` and `verify` commands of the CLI, and each exit code that
 * they can give.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { CHECKS, GUIDANCE } from '../../src/readiness/index.js';
import { CLI_ROUTES, CLI_SCAN_ARGS, CLI_TARGET, runCli } from '../support/cli.js';
import { GOOD_ROUTES, RICH_HOME } from '../support/fixtures.js';
import type { Routes } from '../support/readiness.js';

const VERIFY_OPTIONS = ['--allow-private-addresses', '--no-ua-probes'];

async function verify(
  checkId: string,
  routes: Routes = CLI_ROUTES,
  extra: readonly string[] = [],
): ReturnType<typeof runCli> {
  return runCli(['verify', CLI_TARGET, checkId, ...VERIFY_OPTIONS, ...extra], routes);
}

describe('CLI: explain', () => {
  it('prints the guidance of the check and exits 0, with no request', async () => {
    const run = await runCli(['explain', 'sitemap']);
    assert.equal(run.code, 0, run.err.join('\n'));
    assert.deepEqual(run.requests, []);
    const text = run.out.join('\n');
    const guidance = GUIDANCE['sitemap'];
    assert.ok(guidance !== undefined);
    assert.match(text, /XML sitemap discoverable {2}sitemap/);
    assert.match(text, /discovery · core · weight 4 · medium impact/);
    for (const part of [guidance.problem, guidance.meaning, guidance.docs?.url ?? '']) {
      assert.ok(text.includes(part), part);
    }
    guidance.steps.forEach((step, index) => {
      assert.ok(text.includes(`${index + 1}. ${step}`), step);
    });
    for (const line of (guidance.good?.code ?? '').split('\n')) {
      assert.ok(run.out.includes(`    ${line}`), line);
    }
  });

  it('names the fix, each example and the standards', async () => {
    const withGood = (await runCli(['explain', 'sitemap'])).out;
    assert.ok(withGood.includes('  Fix'));
    assert.ok(withGood.includes('  Good: A sitemap entry with the date of the last change'));
    assert.ok(withGood.includes('  Standards: sitemaps.org, robots.txt'));
    assert.equal(
      withGood.some((line) => line.startsWith('  Bad: ')),
      false,
    );

    const sample = CHECKS.find((check) => GUIDANCE[check.id]?.bad !== undefined);
    assert.ok(sample !== undefined, 'a check of the registry has a bad example');
    const bad = GUIDANCE[sample.id]?.bad;
    const withBad = (await runCli(['explain', sample.id])).out;
    assert.ok(withBad.includes(`  Bad: ${bad?.label}`));
    for (const line of (bad?.code ?? '').split('\n')) assert.ok(withBad.includes(`    ${line}`));
  });

  it('prints the name in bold and the facts in a dim style on a terminal', async () => {
    const run = await runCli(['explain', 'sitemap'], CLI_ROUTES, { colour: true });
    assert.equal(
      run.out[1],
      '  \u001b[1mXML sitemap discoverable\u001b[0m  \u001b[2msitemap\u001b[0m',
    );
    assert.equal(run.out[2], '  \u001b[2mdiscovery · core · weight 4 · medium impact\u001b[0m');
  });

  it('prints each check of the registry', async () => {
    for (const check of CHECKS) {
      const run = await runCli(['explain', check.id]);
      assert.equal(run.code, 0, check.id);
      assert.ok(run.out.join('\n').includes(check.remediation), check.id);
    }
  });

  it('prints one JSON document with --json', async () => {
    const run = await runCli(['explain', 'sitemap', '--json']);
    assert.equal(run.code, 0);
    assert.equal(run.out.length, 1);
    const definition = CHECKS.find((check) => check.id === 'sitemap');
    assert.deepEqual(JSON.parse(run.out[0] ?? ''), {
      id: 'sitemap',
      name: definition?.name,
      category: 'discovery',
      bucket: 'core',
      weight: 4,
      impact: 'medium',
      audiences: ['ai_search_visibility'],
      remediation: definition?.remediation,
      guidance: GUIDANCE['sitemap'],
    });
  });

  it('exits 2 for an id that no check has, and lists the ids', async () => {
    const run = await runCli(['explain', 'sitemaps']);
    assert.equal(run.code, 2);
    assert.deepEqual(run.out, []);
    assert.match(
      run.err.join('\n'),
      /no check has the id "sitemaps"\. The check ids are: .*\bsitemap,/,
    );
  });

  it('exits 2 with the error document for a wrong id with --json', async () => {
    const run = await runCli(['explain', 'sitemaps', '--json']);
    assert.equal(run.code, 2);
    const document = JSON.parse(run.out.join('\n')) as { error: { code: string } };
    assert.equal(document.error.code, 'INVALID_ARGUMENT');
  });

  it('exits 2 for no id, for two ids, and for an option of the scan', async () => {
    for (const argv of [
      ['explain'],
      ['explain', 'sitemap', 'llms-txt'],
      ['explain', 'sitemap', '--dom'],
    ]) {
      const run = await runCli(argv);
      assert.equal(run.code, 2, argv.join(' '));
      assert.deepEqual(run.requests, []);
    }
    const run = await runCli(['explain', 'sitemap', '--dom']);
    assert.match(run.err.join('\n'), /--dom does not apply to honeyguide explain/);
  });
});

describe('CLI: verify', () => {
  it('exits 0 for a check that passes, after one request for a check of the page', async () => {
    const run = await verify('document-metadata');
    assert.equal(run.code, 0, run.err.join('\n'));
    assert.deepEqual(run.requests, [CLI_TARGET]);
    const text = run.out.join('\n');
    assert.match(text, /✓ .*: pass {2}document-metadata/);
    assert.match(text, /^ {2}1 request$/m);
    assert.doesNotMatch(text, /honeyguide explain/);
  });

  it('exits 1 for a check that fails, with the problem and the fix', async () => {
    const run = await verify('llms-txt');
    assert.equal(run.code, 1);
    const text = run.out.join('\n');
    const definition = CHECKS.find((check) => check.id === 'llms-txt');
    assert.match(text, /✗ .*: fail {2}llms-txt/);
    assert.ok(text.includes(GUIDANCE['llms-txt']?.problem ?? ''), text);
    assert.ok(text.includes(definition?.remediation ?? ''), text);
    assert.match(text, /Each step: honeyguide explain llms-txt/);
    assert.match(text, /^ {2}\d\d+ requests$/m);
  });

  it('exits 0 after the fix of that check', async () => {
    const llmsTxt = GOOD_ROUTES['/llms.txt'];
    assert.ok(llmsTxt !== undefined);
    const run = await verify('llms-txt', { ...CLI_ROUTES, '/llms.txt': llmsTxt });
    assert.equal(run.code, 0, run.out.join('\n'));
  });

  it('gives the status its colour on a terminal', async () => {
    const lineOf = async (checkId: string): Promise<string> => {
      const run = await runCli(['verify', CLI_TARGET, checkId, ...VERIFY_OPTIONS], CLI_ROUTES, {
        colour: true,
      });
      return run.out[2] ?? '';
    };
    assert.ok((await lineOf('document-metadata')).startsWith('  \u001b[32m✓ '));
    assert.ok((await lineOf('llms-txt')).startsWith('  \u001b[31m✗ '));
    assert.ok((await lineOf('sitemap')).startsWith('  \u001b[33m~ '));
    assert.ok((await lineOf('openapi-quality')).startsWith('  \u001b[2m· '));
  });

  it('prints the URL that answered only when the homepage redirects', async () => {
    const home = CLI_ROUTES['/'];
    assert.ok(home !== undefined);
    const redirected = {
      ...CLI_ROUTES,
      '/': { status: 302, headers: { location: '/en-us/' } },
      '/en-us/': home,
    };
    const moved = await verify('document-metadata', redirected);
    assert.equal(moved.out[2], `  redirected to ${CLI_TARGET}/en-us/`);
    const direct = await verify('document-metadata');
    assert.equal(
      direct.out.some((line) => line.includes('redirected to')),
      false,
    );
  });

  it('takes --timeout and --deadline', async () => {
    const run = await verify('document-metadata', CLI_ROUTES, [
      '--timeout=5000',
      '--deadline=20000',
    ]);
    assert.equal(run.code, 0, run.err.join('\n'));
  });

  it('exits 1 for a check that passes in part', async () => {
    const run = await verify('sitemap');
    assert.equal(run.code, 1);
    assert.match(run.out.join('\n'), /~ .*: partial {2}sitemap/);
  });

  it('exits 0 for a check that does not apply to the site', async () => {
    const run = await verify('openapi-quality');
    assert.equal(run.code, 0, run.out.join('\n'));
    assert.match(run.out.join('\n'), /· .*: does not apply {2}openapi-quality/);
  });

  it('exits 22 for a check that the scan could not measure', async () => {
    // HTTP 429 says nothing about the file, so the check has no answer.
    const limited = {
      ...CLI_ROUTES,
      '/llms.txt': { status: 429, headers: { 'retry-after': '0' } },
    };
    const run = await verify('llms-txt', limited);
    assert.equal(run.code, 22, run.out.join('\n'));
    assert.match(run.out.join('\n'), /: not measured {2}llms-txt/);
  });

  it('prints one JSON document with --json, and no line on stderr', async () => {
    const run = await verify('llms-txt', CLI_ROUTES, ['--json']);
    assert.equal(run.code, 1);
    assert.equal(run.out.length, 1);
    assert.deepEqual(run.err, []);
    const document = JSON.parse(run.out[0] ?? '') as {
      site: string;
      finalUrl: string;
      requestsMade: number;
      check: { id: string; status: string; remediation: string };
    };
    assert.deepEqual(Object.keys(document), ['site', 'finalUrl', 'check', 'requestsMade']);
    assert.equal(document.site, CLI_TARGET);
    assert.equal(document.finalUrl, `${CLI_TARGET}/`);
    assert.equal(document.requestsMade, run.requests.length);
    assert.equal(document.check.id, 'llms-txt');
    assert.equal(document.check.status, 'fail');
  });

  it('gives the same result as the scan for that check', async () => {
    const scan = await runCli([...CLI_SCAN_ARGS, '--json']);
    const report = JSON.parse(scan.out.join('\n')) as { checks: { id: string }[] };
    for (const id of ['sitemap', 'json-ld', 'trust-pages']) {
      const run = await verify(id, CLI_ROUTES, ['--json']);
      const document = JSON.parse(run.out.join('\n')) as { check: unknown };
      assert.deepEqual(
        document.check,
        report.checks.find((check) => check.id === id),
        id,
      );
    }
  });

  it('says what the command sends before the first request', async () => {
    const run = await verify('sitemap');
    assert.match(
      run.err[0] ?? '',
      /running sitemap on http:\/\/127\.0\.0\.1:8080: 1 request, or about 47 more/,
    );
  });

  it('shows the steps on the progress line', async () => {
    const written: string[] = [];
    await runCli(['verify', CLI_TARGET, 'document-metadata', ...VERIFY_OPTIONS], CLI_ROUTES, {
      progress: { write: (text) => written.push(text) },
    });
    assert.ok(written.some((text) => text.includes('reading the homepage')));
    assert.ok(written.some((text) => /check \d+\/\d+: /.test(text)));
    assert.equal(written.at(-1), '\r\u001b[2K');
  });

  it('prints text of the site in a form that a terminal does not run', async () => {
    const hostile = '\u001b]0;owned\u0007\u009b2J';
    const jsonLd = JSON.stringify({ '@context': 'https://schema.org', '@type': hostile });
    const home = RICH_HOME.replace(
      '<script',
      `<script type="application/ld+json">${jsonLd}</script><script`,
    );
    const routes = {
      ...CLI_ROUTES,
      '/': { headers: { 'content-type': 'text/html' }, chunks: [home] },
    };
    const run = await verify('json-ld', routes);
    const text = [...run.out, ...run.err].join('\n');
    assert.ok(text.includes('\\x1b]0;owned\\x07\\x9b2J'), text);
    for (const control of ['\u001b', '\u0007', '\u009b']) {
      assert.equal(text.includes(control), false);
    }
  });
});

describe('CLI: verify gives no result', () => {
  it('exits 2 for an id that no check has, with no request', async () => {
    const run = await verify('sitemaps');
    assert.equal(run.code, 2);
    assert.deepEqual(run.requests, []);
    assert.match(run.err.join('\n'), /^honeyguide: no check has the id "sitemaps"/m);
  });

  it('exits 2 without a check id, and with one argument too many', async () => {
    for (const argv of [
      ['verify', CLI_TARGET],
      ['verify', CLI_TARGET, 'sitemap', 'llms-txt'],
    ]) {
      const run = await runCli(argv);
      assert.equal(run.code, 2, argv.join(' '));
      assert.match(run.err.join('\n'), /honeyguide verify needs a site and one check id/);
    }
  });

  it('exits 2 for an option that is about the whole report', async () => {
    for (const option of ['--dom', '--probe', '--fail-on=80', '--baseline=report.json']) {
      const run = await verify('sitemap', CLI_ROUTES, [option]);
      assert.equal(run.code, 2, option);
      assert.deepEqual(run.requests, [], option);
      assert.ok(
        run.err.join('\n').includes(`${option.split('=')[0]} does not apply to honeyguide verify`),
        run.err.join('\n'),
      );
    }
  });

  it('exits 2 for a private address without --allow-private-addresses', async () => {
    const run = await runCli(['verify', CLI_TARGET, 'sitemap', '--json']);
    assert.equal(run.code, 2);
    const document = JSON.parse(run.out.join('\n')) as { error: { code: string } };
    assert.equal(document.error.code, 'URL_REFUSED');
  });

  it('exits 20 for a site that gives no answer', async () => {
    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const run = await runCli(['verify', CLI_TARGET, 'sitemap', ...VERIFY_OPTIONS], CLI_ROUTES, {
      fetch: down,
    });
    assert.equal(run.code, 20);
    assert.deepEqual(run.out, []);
    assert.match(run.err.join('\n'), /\[TARGET_UNREACHABLE\]$/);
  });

  it('exits 21 for a site that blocks the scanner, after one request', async () => {
    const run = await verify('sitemap', { '/': { status: 403, chunks: ['Forbidden'] } }, [
      '--json',
    ]);
    assert.equal(run.code, 21);
    assert.equal(run.requests.length, 1);
    const document = JSON.parse(run.out.join('\n')) as { error: { code: string } };
    assert.equal(document.error.code, 'TARGET_BLOCKED');
  });

  it('exits 130 when the user stops the command', async () => {
    const stopped = new AbortController();
    stopped.abort();
    const run = await runCli(['verify', CLI_TARGET, 'sitemap', ...VERIFY_OPTIONS], CLI_ROUTES, {
      signal: stopped.signal,
    });
    assert.equal(run.code, 130);
    assert.deepEqual(run.out, []);
  });
});

describe('CLI: a site with the name of a command', () => {
  it('scans the site when the name is in a URL', async () => {
    const run = await runCli(['https://verify', '--json']);
    const document = JSON.parse(run.out.join('\n')) as { error: { code: string } };
    assert.notEqual(document.error.code, 'INVALID_ARGUMENT');
    assert.notEqual(run.code, 2);
  });

  it('reads no property of Object as a command', async () => {
    const run = await runCli(['constructor', '--json']);
    const document = JSON.parse(run.out.join('\n')) as { error: { code: string } };
    assert.notEqual(document.error.code, 'INTERNAL_ERROR');
  });
});
