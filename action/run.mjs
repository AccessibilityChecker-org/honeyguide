/**
 * The scan step of the GitHub Action (`action.yml`). One honeyguide run prints the markdown
 * report and writes the JSON report and the SARIF log to files, so a job sends the site the
 * requests of one scan.
 *
 * The inputs arrive as environment variables and go to the command as an argument list, never
 * through a shell, so a URL or a flag cannot inject a command. This step never fails: the last
 * step of the action applies the exit code, after the upload to code scanning.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const input = (name, fallback = '') => (env[name] ?? '').trim() || fallback;

const url = input('HG_URL');
const failOn = input('HG_FAIL_ON', 'not-ready');
const baseline = input('HG_BASELINE');
const format = input('HG_FORMAT', 'markdown');
const dom = input('HG_DOM', 'false') === 'true';
const uaProbes = input('HG_UA_PROBES', 'true') !== 'false';
const extra = input('HG_ARGS').split(/\s+/).filter(Boolean);
const cli = input('HG_CLI');
const actionPath = input('GITHUB_ACTION_PATH', process.cwd());
const temp = input('RUNNER_TEMP', process.cwd());

function output(name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}
function summary(markdown) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}
/** A workflow command needs %, CR and LF escaped, or the text of a site could forge one. */
function escape(text) {
  return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}
function stop(message, code = 2) {
  console.log(`::error::${escape(message)}`);
  output('exit-code', code);
  process.exit(0);
}

if (url === '') stop('The url input is required.');
if (format !== 'markdown' && format !== 'json') {
  stop(`The format input is "${format}". Use markdown or json.`);
}
if (baseline !== '' && !existsSync(baseline)) stop(`The baseline file ${baseline} does not exist.`);

// One name for each step, so two scans in one job do not share a file.
const id = input('GITHUB_ACTION', 'scan').replace(/[^\w-]/g, '_');
const reportFile = join(temp, `honeyguide-${id}.json`);
const sarifFile = join(temp, `honeyguide-${id}.sarif`);
// A file from an earlier run must not pass for the result of this one.
rmSync(reportFile, { force: true });
rmSync(sarifFile, { force: true });
const args = [
  url,
  '--format=markdown',
  `--json-file=${reportFile}`,
  `--sarif-file=${sarifFile}`,
  // A score of 0 or more always passes: "never" only reports.
  `--fail-on=${failOn === 'never' ? '0' : failOn}`,
];
if (baseline !== '') args.push(`--baseline=${baseline}`);
if (dom) args.push('--dom');
if (!uaProbes) args.push('--no-ua-probes');
args.push(...extra);

let command;
let commandArgs;
if (cli === '') {
  const version =
    input('HG_VERSION') ||
    JSON.parse(readFileSync(join(actionPath, 'package.json'), 'utf8')).version;
  const packages = ['-p', `honeyguide@${version}`];
  if (dom) packages.push('-p', 'jsdom@31');
  command = 'npx';
  commandArgs = ['--yes', ...packages, 'honeyguide', ...args];
  console.log(`honeyguide@${version} ${args.join(' ')}`);
} else {
  command = process.execPath;
  commandArgs = [cli, ...args];
  console.log(`${cli} ${args.join(' ')}`);
}

const run = spawnSync(command, commandArgs, {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'inherit'],
});
const exitCode = run.status ?? 22;
output('exit-code', exitCode);

if (!existsSync(reportFile)) {
  // Exit codes 2 and 20 to 22 give the reason on stderr and no report.
  summary(
    `### Honeyguide: no report for ${url}\n\nExit code ${exitCode}. The log of the scan step gives the reason.`,
  );
  output('report-file', '');
  output('sarif-file', '');
  process.exit(0);
}

const report = JSON.parse(readFileSync(reportFile, 'utf8'));
output('score', report.score);
output('tier', report.tier);
output('report-file', reportFile);
output('sarif-file', existsSync(sarifFile) ? sarifFile : '');

const failed = report.checks.filter((check) => check.status === 'fail');
if (format === 'markdown') {
  summary(run.stdout);
} else {
  const rows = failed.map((check) => `| ${check.name} | ${check.impact} |`);
  summary(
    [
      `### Honeyguide: ${report.finalUrl}`,
      '',
      `**${report.score} / 100, ${report.label ?? report.tier}**`,
      '',
      failed.length === 0
        ? 'No check failed.'
        : ['| Failed check | Impact |', '| --- | --- |', ...rows].join('\n'),
      '',
      `The full JSON report is at \`${reportFile}\` (the report-file output).`,
    ].join('\n'),
  );
}

for (const check of failed.filter((item) => item.impact === 'high').slice(0, 10)) {
  console.log(`::error title=${escape(`Honeyguide: ${check.name}`)}::${escape(check.evidence)}`);
}
console.log(`Score ${report.score} / 100 (${report.tier}), exit code ${exitCode}.`);
