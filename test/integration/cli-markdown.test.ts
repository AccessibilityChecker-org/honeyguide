/**
 * The `--format` option of the CLI, and each exit code of a run with
 * `--format=markdown`. `test/security/markdown-output.test.ts` has the tests
 * of hostile site text.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { DATA_NOTE, renderMarkdown } from '../../src/cli/markdown.js';
import { CLI_ROUTES, CLI_SCAN_ARGS, CLI_TARGET, runCli } from '../support/cli.js';
import { GOOD_ROUTES } from '../support/fixtures.js';
import { fixedProbePaths, routedFetch, scanRoutes } from '../support/readiness.js';

const MARKDOWN = [...CLI_SCAN_ARGS, '--format=markdown'];

describe('CLI: --format=markdown', () => {
  it('prints one Markdown document on stdout and exits 0', async () => {
    const run = await runCli(MARKDOWN);
    assert.equal(run.code, 0, run.err.join('\n'));
    assert.equal(run.out.length, 1);
    const lines = (run.out[0] ?? '').split('\n');
    assert.equal(lines[0], '# Honeyguide readiness report');
    assert.equal(lines[2], DATA_NOTE, 'the note is before the first quote');
    assert.equal(lines.at(-1), DATA_NOTE, 'the note ends the report');
    assert.equal(lines.at(-3), '## About the quoted text');
    assert.deepEqual(lines.slice(4, 9), ['Site:', '', '```text', CLI_TARGET, '```']);
  });

  it('has the score, the result of each check, and the fix of a check that fails', async () => {
    const scan = await runCli([...CLI_SCAN_ARGS, '--json']);
    const report = JSON.parse(scan.out.join('\n')) as {
      score: number;
      checks: {
        id: string;
        name: string;
        status: string;
        evidence: string;
        remediation?: string;
      }[];
    };
    const markdown = (await runCli(MARKDOWN)).out[0] ?? '';
    assert.ok(markdown.includes(`**Score: ${report.score} / 100.** Tier: Operable with friction.`));
    const words: Record<string, string> = { na: 'does not apply' };
    // The Markdown output cuts a quote at 200 characters, and the evidence of `trust-pages` is longer.
    const quoted = (text: string): string => (text.length > 200 ? `${text.slice(0, 199)}…` : text);
    assert.ok(report.checks.some((check) => check.evidence.length > 200));
    for (const check of report.checks) {
      const status = words[check.status] ?? check.status;
      const entry = [
        `**${status}**: ${check.name} (\`${check.id}\`)`,
        '',
        '```text',
        quoted(check.evidence),
        '```',
      ];
      assert.ok(fixedProbePaths(markdown).includes(fixedProbePaths(entry.join('\n'))), check.id);
      assert.ok(markdown.includes(check.remediation ?? ''), check.id);
    }
    assert.ok(markdown.includes('## What to fix\n\n### '), markdown);
    assert.ok(markdown.includes('An example: `honeyguide explain llms-txt`.'));
    assert.match(markdown, /^1\. \S/m);
  });

  it('keeps stderr as it is for the text report', async () => {
    const text = await runCli(CLI_SCAN_ARGS);
    const markdown = await runCli(MARKDOWN);
    assert.deepEqual(markdown.err, text.err);
  });

  it('exits 1 when the gate fails, with the report on stdout and the reason on stderr', async () => {
    const run = await runCli([...MARKDOWN, '--fail-on=99']);
    assert.equal(run.code, 1);
    assert.equal(run.out.length, 1);
    assert.match(run.out[0] ?? '', /^# Honeyguide readiness report/);
    assert.match(run.err.join('\n'), /gate failed: score below 99/);
  });

  it('exits 2 for a value that is not a format, with no request', async () => {
    for (const argument of ['--format=html', '--format', '--format=']) {
      const run = await runCli([...CLI_SCAN_ARGS, argument]);
      assert.equal(run.code, 2, argument);
      assert.deepEqual(run.out, []);
      assert.deepEqual(run.requests, []);
    }
    const run = await runCli([...CLI_SCAN_ARGS, '--format=html']);
    assert.match(
      run.err.join('\n'),
      /unknown --format value "html"\. Use one of: text, json, markdown/,
    );
  });

  it('exits 2 for --json with another format', async () => {
    for (const format of ['markdown', 'text']) {
      const run = await runCli([...CLI_SCAN_ARGS, '--json', `--format=${format}`]);
      assert.equal(run.code, 2, format);
      assert.match(run.err.join('\n'), /--json and --format=\w+ name two formats/);
      const document = JSON.parse(run.out.join('\n')) as { error: { code: string } };
      assert.equal(document.error.code, 'INVALID_ARGUMENT');
    }
  });

  it('exits 2 for a private address, with nothing on stdout', async () => {
    const run = await runCli([CLI_TARGET, '--format=markdown']);
    assert.equal(run.code, 2);
    assert.deepEqual(run.out, []);
  });

  it('exits 20 for a site that gives no answer, with nothing on stdout', async () => {
    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const run = await runCli(MARKDOWN, CLI_ROUTES, { fetch: down });
    assert.equal(run.code, 20);
    assert.deepEqual(run.out, []);
    assert.match(run.err.join('\n'), /\[TARGET_UNREACHABLE\]$/);
  });

  it('exits 21 for a site that blocks the scanner, with nothing on stdout', async () => {
    const run = await runCli(MARKDOWN, { '/': { status: 403, chunks: ['Forbidden'] } });
    assert.equal(run.code, 21);
    assert.deepEqual(run.out, []);
  });

  it('exits 22 for a scan that does not finish, with nothing on stdout', async () => {
    const onlyHome = (async (url: string, init: RequestInit) => {
      if (new URL(url).pathname === '/') return routedFetch(CLI_ROUTES).fetch(url, init);
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    }) as unknown as typeof fetch;
    const run = await runCli([...MARKDOWN, '--deadline=2000'], CLI_ROUTES, { fetch: onlyHome });
    assert.equal(run.code, 22, run.err.join('\n'));
    assert.deepEqual(run.out, []);
  });

  it('exits 130 when the user stops the scan, with nothing on stdout', async () => {
    const stopped = new AbortController();
    stopped.abort();
    const run = await runCli(MARKDOWN, CLI_ROUTES, { signal: stopped.signal });
    assert.equal(run.code, 130);
    assert.deepEqual(run.out, []);
  });

  it('does not apply to verify and explain', async () => {
    const verify = await runCli(['verify', CLI_TARGET, 'sitemap', '--format=markdown']);
    assert.equal(verify.code, 2);
    assert.match(verify.err.join('\n'), /--format does not apply to honeyguide verify/);
    const explain = await runCli(['explain', 'sitemap', '--format=markdown']);
    assert.equal(explain.code, 2);
  });
});

describe('CLI: --format=json and --format=text', () => {
  const stable = (lines: readonly string[]): string[] =>
    lines.map((line) =>
      fixedProbePaths(line)
        .replace(/"(checkedAt|elapsedMs)": [^,]+/g, '"$1": 0')
        .replace(/requests in [\d.]+s/, 'requests'),
    );

  it('gives the --json document for --format=json, also next to --json', async () => {
    const json = await runCli([...CLI_SCAN_ARGS, '--json']);
    for (const extra of [['--format=json'], ['--json', '--format=json']]) {
      const run = await runCli([...CLI_SCAN_ARGS, ...extra]);
      assert.equal(run.code, 0);
      assert.deepEqual(stable(run.out), stable(json.out));
      assert.deepEqual(run.err, [], 'no banner, as with --json');
    }
  });

  it('prints no gate line on stderr with --format=json', async () => {
    const run = await runCli([...CLI_SCAN_ARGS, '--format=json', '--fail-on=99']);
    assert.equal(run.code, 1);
    assert.deepEqual(run.err, []);
  });

  it('prints the error document for a wrong argument with --format=json', async () => {
    const run = await runCli([...CLI_SCAN_ARGS, '--format=json', '--timeout=soon']);
    assert.equal(run.code, 2);
    const document = JSON.parse(run.out.join('\n')) as { error: { code: string } };
    assert.equal(document.error.code, 'INVALID_ARGUMENT');
  });

  it('gives the text report for --format=text', async () => {
    const text = await runCli(CLI_SCAN_ARGS);
    const run = await runCli([...CLI_SCAN_ARGS, '--format=text']);
    assert.deepEqual(stable(run.out), stable(text.out));
  });
});

describe('Markdown output: the sections of a report', () => {
  it('has the change from the baseline, with words for each status', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES);
    const markdown = renderMarkdown(report, {
      dom: null,
      change: {
        score: 80,
        scoreChange: 12.5,
        checks: [
          { id: 'llms-txt', from: 'fail', to: 'pass' },
          { id: 'openapi-spec', from: 'na', to: 'partial' },
        ],
      },
    });
    const section = markdown.slice(markdown.indexOf('## Change from the baseline'));
    assert.ok(section.includes(`Score ${report.score}, was 80 (change: 12.5).`), section);
    assert.ok(
      section.includes('- `llms-txt`: fail to pass\n- `openapi-spec`: does not apply to partial'),
    );
  });

  it('has no fix section, no baseline section and no DOM section for a site with nothing to fix', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES);
    const passing = {
      ...report,
      warnings: [],
      checks: report.checks.filter((check) => check.remediation === undefined),
    };
    const markdown = renderMarkdown(passing, { dom: null, change: null });
    const headings = markdown.split('\n').filter((line) => line.startsWith('## '));
    assert.deepEqual(headings, ['## Checks', '## Emerging signals', '## About the quoted text']);
  });

  it('says that the readable floor set the tier', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES);
    const floor = 'The site is reachable and server-rendered, so the tier is not below';
    assert.equal(renderMarkdown(report, { dom: null, change: null }).includes(floor), false);
    const floored = { ...report, tier: 'operable' as const, tierNote: 'readable floor' };
    assert.ok(renderMarkdown(floored, { dom: null, change: null }).includes(floor));
  });

  it('marks a check that the scan could not measure', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES);
    const checks = report.checks.map((check) =>
      check.id === 'sitemap' ? { ...check, status: 'na' as const, unmeasured: true } : check,
    );
    const markdown = renderMarkdown({ ...report, checks }, { dom: null, change: null });
    assert.ok(markdown.includes('**not measured**: XML sitemap discoverable (`sitemap`)'));
  });
});
