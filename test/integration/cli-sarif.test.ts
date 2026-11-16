/**
 * The `--sarif` output of the CLI. Each document must be valid against the
 * SARIF 2.1.0 schema of OASIS, which `test/fixtures/sarif-schema-2.1.0.json` holds.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import draft04 from 'ajv-draft-04';
import { describe, it } from 'vitest';

import { main } from '../../src/cli/main.js';
import { renderSarif } from '../../src/cli/sarif.js';
import { GUIDANCE } from '../../src/readiness/index.js';
import { metaById } from '../../src/registry.js';
import { CLI_ROUTES, CLI_SCAN_ARGS, CLI_TARGET, runCli } from '../support/cli.js';
import { BUILT_DOM_CHILD } from '../support/dom-child.js';
import { RICH_HOME } from '../support/fixtures.js';
import { fixedProbePaths, routedFetch, scanRoutes } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

const SARIF = [...CLI_SCAN_ARGS, '--sarif'];

const ajv = new draft04.default({
  // Ajv has no check for these formats unless a caller adds one.
  formats: {
    uri: (text: string) => URL.canParse(text),
    'uri-reference': (text: string) => URL.canParse(text, 'https://base.example/'),
    'date-time': (text: string) => !Number.isNaN(Date.parse(text)),
  },
});
const validate = ajv.compile(
  JSON.parse(
    readFileSync(new URL('../fixtures/sarif-schema-2.1.0.json', import.meta.url), 'utf8'),
  ) as object,
);

interface SarifResult {
  readonly ruleId: string;
  readonly ruleIndex: number;
  readonly level: string;
  readonly message: { readonly text: string };
  readonly locations: readonly {
    readonly physicalLocation: {
      readonly artifactLocation: { readonly uri: string; readonly uriBaseId: string };
    };
    readonly logicalLocations?: readonly {
      readonly fullyQualifiedName: string;
      readonly kind: string;
    }[];
  }[];
  readonly partialFingerprints: Readonly<Record<string, string>>;
}

interface SarifRule {
  readonly id: string;
  readonly shortDescription: { readonly text: string };
  readonly fullDescription: { readonly text: string };
  readonly help: { readonly text: string };
  readonly helpUri?: string;
  readonly defaultConfiguration: { readonly level: string };
}

interface Notification {
  readonly level: string;
  readonly message: { readonly text: string };
}

interface SarifLog {
  readonly $schema: string;
  readonly version: string;
  readonly runs: readonly {
    readonly tool: {
      readonly driver: {
        readonly name: string;
        readonly version: string;
        readonly rules: readonly SarifRule[];
      };
    };
    readonly originalUriBaseIds: Readonly<Record<string, { readonly uri: string }>>;
    readonly invocations: readonly {
      readonly executionSuccessful: boolean;
      readonly toolExecutionNotifications?: readonly Notification[];
    }[];
    readonly results: readonly SarifResult[];
    readonly properties: Readonly<Record<string, unknown>>;
  }[];
}

/** The one SARIF document on stdout, which must be valid against the schema. */
function sarifOf(out: readonly string[]): SarifLog['runs'][number] {
  assert.equal(out.length, 1, 'stdout holds exactly one document');
  const log = JSON.parse(out[0] ?? '') as SarifLog;
  assert.ok(validate(log), JSON.stringify(validate.errors, null, 2));
  assert.equal(log.version, '2.1.0');
  assert.equal(log.runs.length, 1);
  const [run] = log.runs;
  assert.ok(run !== undefined);
  return run;
}

interface JsonCheck {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly impact: string;
  readonly evidence: string;
  readonly unmeasured?: boolean;
}

interface JsonReport {
  readonly score: number;
  readonly tier: string;
  readonly scoringVersion: number;
  readonly finalUrl: string;
  readonly checks: readonly JsonCheck[];
}

async function jsonReport(routes: Routes = CLI_ROUTES): Promise<JsonReport> {
  const run = await runCli([...CLI_SCAN_ARGS, '--json'], routes);
  return JSON.parse(run.out.join('\n')) as JsonReport;
}

/** The URL that a location names: its URI, resolved against the base URI of its id. */
function urlOf(run: SarifLog['runs'][number], result: SarifResult): string {
  const [location] = result.locations;
  assert.ok(location !== undefined);
  const { uri, uriBaseId } = location.physicalLocation.artifactLocation;
  const base = run.originalUriBaseIds[uriBaseId];
  assert.ok(base !== undefined, uriBaseId);
  return new URL(uri, base.uri).href;
}

describe('CLI: --sarif', () => {
  it('prints one valid SARIF 2.1.0 document on stdout and exits 0', async () => {
    const run = await runCli(SARIF);
    assert.equal(run.code, 0, run.err.join('\n'));
    const sarif = sarifOf(run.out);
    assert.equal(sarif.tool.driver.name, 'honeyguide');
    assert.match(sarif.tool.driver.version, /^\d+\.\d+\.\d+/);
    assert.equal(sarif.invocations[0]?.executionSuccessful, true);
  });

  it('gives the same document for --format=sarif', async () => {
    const flag = await runCli(SARIF);
    const format = await runCli([...CLI_SCAN_ARGS, '--format=sarif']);
    assert.equal(format.code, 0);
    assert.deepEqual(format.out.map(fixedProbePaths), flag.out.map(fixedProbePaths));
  });

  it('has one result for each check that fails or passes in part, and no other result', async () => {
    const report = await jsonReport();
    const sarif = sarifOf((await runCli(SARIF)).out);
    const expected = report.checks.filter(
      (check) => check.status === 'fail' || check.status === 'partial',
    );
    assert.ok(expected.some((check) => check.status === 'fail'));
    assert.ok(expected.some((check) => check.status === 'partial'));
    assert.ok(report.checks.some((check) => check.status === 'pass'));
    assert.ok(report.checks.some((check) => check.status === 'na'));
    assert.deepEqual(
      sarif.results.map((result) => result.ruleId),
      expected.map((check) => check.id),
    );
    for (const [index, check] of expected.entries()) {
      const result = sarif.results[index];
      assert.equal(
        fixedProbePaths(result?.message.text ?? ''),
        fixedProbePaths(check.evidence),
        check.id,
      );
    }
  });

  it('sets the level from the status and the impact of the check', async () => {
    const report = await scanRoutes('https://store.example', CLI_ROUTES);
    const [first, second, third, fourth] = report.checks;
    assert.ok(first !== undefined && second !== undefined);
    assert.ok(third !== undefined && fourth !== undefined);
    const checks = [
      { ...first, status: 'fail' as const, impact: 'high' as const },
      { ...second, status: 'fail' as const, impact: 'medium' as const },
      { ...third, status: 'fail' as const, impact: 'low' as const },
      { ...fourth, status: 'partial' as const, impact: 'high' as const },
    ];
    const log = renderSarif({ ...report, checks }, null);
    assert.ok(validate(log), JSON.stringify(validate.errors));
    const [run] = log.runs;
    assert.deepEqual(
      run.results.map((result) => result.level),
      ['error', 'warning', 'warning', 'note'],
    );
    assert.deepEqual(
      run.tool.driver.rules.map((rule) => rule.defaultConfiguration.level),
      ['error', 'warning', 'warning', 'error'],
    );
  });

  it('has a rule for each check of the report, and each result points at its rule', async () => {
    const report = await jsonReport();
    const sarif = sarifOf((await runCli(SARIF)).out);
    const { rules } = sarif.tool.driver;
    assert.deepEqual(
      rules.map((rule) => rule.id),
      report.checks.map((check) => check.id),
    );
    for (const result of sarif.results) {
      assert.equal(rules[result.ruleIndex]?.id, result.ruleId);
    }
    const llms = rules.find((rule) => rule.id === 'llms-txt');
    assert.equal(llms?.shortDescription.text, 'llms.txt guide');
    assert.match(llms.fullDescription.text, /\S/);
    const { steps } = GUIDANCE['llms-txt'];
    assert.ok(steps.length > 1);
    assert.equal(llms.help.text, steps.map((step, index) => `${index + 1}. ${step}`).join('\n'));
    assert.equal(llms.helpUri, 'https://llmstxt.org/');
    assert.equal(llms.defaultConfiguration.level, 'warning');
    for (const rule of rules) {
      // GitHub code scanning cuts a longer text.
      assert.ok(rule.shortDescription.text.length <= 1024, rule.id);
      assert.ok(rule.fullDescription.text.length <= 1024, rule.id);
      assert.match(rule.help.text, /\S/, rule.id);
    }
  });

  it('locates each result at the scanned URL, as a URI relative to the origin', async () => {
    const report = await jsonReport();
    const sarif = sarifOf((await runCli(SARIF)).out);
    assert.deepEqual(sarif.originalUriBaseIds, { SITE: { uri: `${CLI_TARGET}/` } });
    assert.ok(sarif.results.length > 0);
    for (const result of sarif.results) {
      assert.equal(urlOf(sarif, result), report.finalUrl);
      const [location] = result.locations;
      // GitHub code scanning refuses a file with an absolute URI that is not a `file:` URI.
      assert.equal(URL.canParse(location?.physicalLocation.artifactLocation.uri ?? ''), false);
      assert.notEqual(location?.physicalLocation.artifactLocation.uri, '');
    }
  });

  it('keeps the path and the query of a homepage that is not at the root', async () => {
    // A relative URI that starts with `en:home` has the form of an absolute URI.
    const routes: Routes = {
      ...CLI_ROUTES,
      '/': { status: 302, headers: { location: '/en:home/start?ref=a b' }, chunks: [''] },
      '/en:home/start': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
    };
    const report = await jsonReport(routes);
    assert.equal(report.finalUrl, `${CLI_TARGET}/en:home/start?ref=a%20b`);
    const sarif = sarifOf((await runCli(SARIF, routes)).out);
    const [result] = sarif.results;
    assert.ok(result !== undefined);
    assert.equal(
      result.locations[0]?.physicalLocation.artifactLocation.uri,
      './en:home/start?ref=a%20b',
    );
    assert.equal(urlOf(sarif, result), report.finalUrl);
  });

  it('gives each result a fingerprint that is the same in the next scan', async () => {
    const first = sarifOf((await runCli(SARIF)).out);
    const second = sarifOf((await runCli(SARIF)).out);
    const prints = first.results.map((result) => result.partialFingerprints);
    assert.deepEqual(
      prints,
      second.results.map((result) => result.partialFingerprints),
    );
    const values = prints.map((print) => print['primaryLocationLineHash']);
    assert.equal(new Set(values).size, values.length);
    assert.ok(values.every((value) => typeof value === 'string' && value !== ''));
  });

  it('has the score, the tier and the scoring version of the report', async () => {
    const report = await jsonReport();
    const sarif = sarifOf((await runCli(SARIF)).out);
    assert.deepEqual(sarif.properties, {
      score: report.score,
      tier: report.tier,
      scoringVersion: report.scoringVersion,
    });
  });

  it('has no result for a check that the scan could not measure', async () => {
    const report = await scanRoutes('https://store.example', CLI_ROUTES);
    const failing = report.checks.find((check) => check.status === 'fail');
    assert.ok(failing !== undefined);
    const checks = report.checks.map((check) =>
      check === failing ? { ...check, status: 'na' as const, unmeasured: true } : check,
    );
    const log = renderSarif({ ...report, checks }, null) as unknown as SarifLog;
    assert.ok(validate(log), JSON.stringify(validate.errors));
    assert.equal(
      log.runs[0]?.results.some((result) => result.ruleId === failing.id),
      false,
    );
  });

  it('has each note of the scan as a notification', async () => {
    const report = await scanRoutes('https://store.example', CLI_ROUTES);
    const quiet = renderSarif({ ...report, warnings: [] }, null);
    assert.ok(validate(quiet), JSON.stringify(validate.errors));
    assert.deepEqual(quiet.runs[0].invocations, [{ executionSuccessful: true }]);
    const log = renderSarif(
      { ...report, warnings: ['The scan used its request budget'] },
      null,
    ) as unknown as SarifLog;
    assert.ok(validate(log), JSON.stringify(validate.errors));
    assert.deepEqual(log.runs[0]?.invocations, [
      {
        executionSuccessful: true,
        toolExecutionNotifications: [
          { level: 'warning', message: { text: 'The scan used its request budget' } },
        ],
      },
    ]);
  });

  it('keeps stderr as it is for the text report', async () => {
    const text = await runCli(CLI_SCAN_ARGS);
    const sarif = await runCli(SARIF);
    assert.deepEqual(sarif.err, text.err);
  });

  it('exits 1 when the gate fails, with the document on stdout and the reason on stderr', async () => {
    const run = await runCli([...SARIF, '--fail-on=99']);
    assert.equal(run.code, 1);
    sarifOf(run.out);
    assert.match(run.err.join('\n'), /gate failed: score below 99/);
  });

  it('exits 2 for --sarif with another format, with no request', async () => {
    for (const extra of ['--json', '--format=markdown', '--format=json', '--format=text']) {
      const run = await runCli([...SARIF, extra]);
      assert.equal(run.code, 2, extra);
      assert.deepEqual(run.requests, []);
      assert.match(run.err.join('\n'), /name two formats\. Use one/, extra);
    }
    const flags = await runCli([...SARIF, '--json']);
    assert.match(flags.err.join('\n'), /--json and --sarif name two formats\. Use one/);
    const both = await runCli([...SARIF, '--format=sarif']);
    assert.equal(both.code, 0);
  });

  it('exits 20 for a site that gives no answer, with nothing on stdout', async () => {
    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const run = await runCli(SARIF, CLI_ROUTES, { fetch: down });
    assert.equal(run.code, 20);
    assert.deepEqual(run.out, []);
  });

  it('does not apply to verify and explain', async () => {
    const verify = await runCli(['verify', CLI_TARGET, 'sitemap', '--sarif']);
    assert.equal(verify.code, 2);
    assert.match(verify.err.join('\n'), /--sarif does not apply to honeyguide verify/);
    assert.equal((await runCli(['explain', 'sitemap', '--sarif'])).code, 2);
  });

  it('writes a control character of the site as an escape', async () => {
    // The evidence of `markdown-negotiation` quotes the Content-Type of the site.
    const routes: Routes = {
      ...CLI_ROUTES,
      '/': { headers: { 'content-type': 'text/html; note=a\u009bb' }, chunks: [RICH_HOME] },
    };
    const run = await runCli(SARIF, routes);
    sarifOf(run.out);
    const text = run.out.join('\n');
    assert.ok(text.includes('note=a\\u009bb'), 'the text of the site is in the log');
    assert.equal(/[\u007f-\u009f]/u.test(text), false);
  });
});

describe('CLI: --sarif with --dom', () => {
  const CONTROLS =
    '<div id="buy" onclick="x()">Buy</div><div class="more" onclick="y()">More</div>';

  /** A scan with `--dom` of a home page with this content. `--json` in `format` replaces `--sarif`. */
  async function domRun(
    content: string,
    format: readonly string[] = ['--sarif'],
    jsdom?: string,
    extra: readonly string[] = [],
  ): Promise<{ code: number; out: string[]; err: string[] }> {
    const home = RICH_HOME.replace('<main>', `<main>${content}`);
    const out: string[] = [];
    const err: string[] = [];
    const code = await main([...CLI_SCAN_ARGS, '--dom', ...format, ...extra], {
      output: { log: (message) => out.push(message), error: (message) => err.push(message) },
      colour: false,
      fetch: routedFetch({
        ...CLI_ROUTES,
        '/': { headers: { 'content-type': 'text/html' }, chunks: [home] },
      }).fetch,
      domChild: { url: BUILT_DOM_CHILD, ...(jsdom === undefined ? {} : { jsdom }) },
    });
    return { code, out, err };
  }

  /** Each notification of the run that is not a note of the readiness scan. */
  function domNotifications(run: SarifLog['runs'][number]): readonly Notification[] {
    return (run.invocations[0]?.toolExecutionNotifications ?? []).filter(
      (notification) => notification.level !== 'warning',
    );
  }

  /** The element paths of the one rule that `CONTROLS` breaks, from a `--json` document. */
  function targetsOf(out: readonly string[]): readonly string[] {
    const { dom } = JSON.parse(out.join('\n')) as {
      dom: { violations: { id: string; targets: string[] }[] };
    };
    const finding = dom.violations.find(
      (violation) => violation.id === 'honeyguide-nonsemantic-control',
    );
    assert.ok(finding !== undefined);
    return finding.targets;
  }

  it('has one result for each element of a DOM rule, with the path of the element', async () => {
    const run = await domRun(CONTROLS);
    assert.equal(run.code, 0, run.err.join('\n'));
    const sarif = sarifOf(run.out);
    const results = sarif.results.filter(
      (result) => result.ruleId === 'honeyguide-nonsemantic-control',
    );
    const elements = results.map((result) => result.locations[0]?.logicalLocations);
    assert.equal(elements.length, 2);
    // The path of an element is the path that `--json` gives.
    const json = await domRun(CONTROLS, ['--json']);
    assert.deepEqual(
      elements,
      targetsOf(json.out).map((path) => [{ fullyQualifiedName: path, kind: 'element' }]),
    );
    assert.match(elements[0]?.[0]?.fullyQualifiedName ?? '', /#buy$/);
    assert.deepEqual(domNotifications(sarif), [], 'the log has each element');
    for (const result of results) {
      assert.equal(result.level, 'error', 'the agent impact of the rule is blocker');
      assert.equal(urlOf(sarif, result), `${CLI_TARGET}/`);
      assert.equal(sarif.tool.driver.rules[result.ruleIndex]?.id, result.ruleId);
    }
    const prints = results.map((result) => result.partialFingerprints['primaryLocationLineHash']);
    assert.equal(new Set(prints).size, 2);
    const rule = sarif.tool.driver.rules.find(
      (candidate) => candidate.id === 'honeyguide-nonsemantic-control',
    );
    const known = metaById.get('honeyguide-nonsemantic-control');
    assert.ok(known !== undefined);
    assert.deepEqual(rule, {
      id: known.id,
      shortDescription: { text: known.name },
      fullDescription: { text: known.description },
      help: { text: known.remediation },
      helpUri: known.helpUrl,
      defaultConfiguration: { level: 'error' },
      properties: { tags: ['dom'] },
    });
    assert.deepEqual(new Set(results.map((result) => result.message.text)), new Set([known.help]));
  });

  it('lists at most 100 elements of one rule, and says how many the page has', async () => {
    const many = '<div onclick="x()">x</div>'.repeat(130);
    const sarif = sarifOf((await domRun(many)).out);
    const results = sarif.results.filter(
      (result) => result.ruleId === 'honeyguide-nonsemantic-control',
    );
    assert.equal(results.length, 100);
    assert.deepEqual(domNotifications(sarif), [
      {
        level: 'note',
        message: {
          text: 'honeyguide-nonsemantic-control: the log has the first 100 of 130 elements',
        },
      },
    ]);
    const json = await domRun(many, ['--json']);
    assert.equal(targetsOf(json.out).length, 100);
  });

  it('lists no element after the paths of one rule have 16,384 characters', async () => {
    // The path of an element with an id that no other element has is that id.
    const long = `<div id="${'a'.repeat(9000)}" onclick="x()">x</div>`;
    const longer = `<div id="${'b'.repeat(9000)}" onclick="x()">x</div>`;
    const run = await domRun(`${long}${longer}<div id="buy" onclick="x()">x</div>`);
    const sarif = sarifOf(run.out);
    const results = sarif.results.filter(
      (result) => result.ruleId === 'honeyguide-nonsemantic-control',
    );
    assert.deepEqual(
      results.map((result) => result.locations[0]?.logicalLocations?.[0]?.fullyQualifiedName),
      [`#${'a'.repeat(9000)}`],
    );
    assert.deepEqual(domNotifications(sarif), [
      {
        level: 'note',
        message: { text: 'honeyguide-nonsemantic-control: the log has the first 1 of 3 elements' },
      },
    ]);
  });

  it('has no DOM rule without --dom', async () => {
    const sarif = sarifOf((await runCli(SARIF)).out);
    assert.equal(
      sarif.tool.driver.rules.some((rule) => rule.id.startsWith('honeyguide-')),
      false,
    );
  });

  it('says in a notification that the DOM phase gave no findings', async () => {
    const standIn = new URL('../support/jsdom-stand-in.mjs', import.meta.url);
    standIn.search = 'major=30';
    const run = await domRun(CONTROLS, ['--sarif'], standIn.href);
    assert.equal(run.code, 0, run.err.join('\n'));
    const sarif = sarifOf(run.out);
    const [invocation] = sarif.invocations;
    assert.equal(invocation?.executionSuccessful, true);
    const [notification, ...others] = domNotifications(sarif);
    assert.deepEqual(others, []);
    assert.equal(notification?.level, 'error');
    assert.match(notification.message.text, /jsdom 30/);
  });

  it('reports a DOM phase that a limit stopped as a run that did not succeed', async () => {
    const standIn = new URL('../support/jsdom-stand-in.mjs', import.meta.url);
    standIn.search = 'endless';
    const stopped = await domRun(CONTROLS, ['--sarif'], standIn.href, ['--deadline=3000']);
    assert.equal(stopped.code, 22, stopped.err.join('\n'));
    assert.equal(sarifOf(stopped.out).invocations[0]?.executionSuccessful, false);
  });
});
