# Honeyguide

[![CI](https://github.com/AccessibilityChecker-org/honeyguide/actions/workflows/ci.yml/badge.svg)](https://github.com/AccessibilityChecker-org/honeyguide/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/honeyguide)](https://www.npmjs.com/package/honeyguide) [![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

AI agents visit websites for people: they search, read and buy. Honeyguide scans a site
and tells you where an agent can get stuck. It gives a score from 0 to 100, the evidence for
each check, and a fix for each check that fails.

A site can look open and still stop agents. robots.txt allows the AI user agents, but the
WAF answers 403 to them. Or the server sends an empty app shell, so an agent without
JavaScript reads nothing.

**Try it without installing:** the free scanner on
[AccessibilityChecker.org](https://www.accessibilitychecker.org/?utm_source=github&utm_medium=readme&utm_campaign=honeyguide)
runs these checks in the browser.

## Add to CI in 30 seconds

Save this as `.github/workflows/honeyguide.yml`, with your URL:

```yaml
name: Agent readiness
on: { pull_request: {}, push: { branches: [main] } }
permissions: { contents: read, security-events: write }
jobs:
  honeyguide:
    runs-on: ubuntu-latest
    steps:
      - uses: AccessibilityChecker-org/honeyguide@v1
        with: { url: https://example.com, fail-on: struggling }
```

The job fails when the site is `struggling` or worse, the job summary shows the report,
and each failed check goes to code scanning. [The action](#the-github-action) lists the
inputs, and [examples/workflows](./examples/workflows) has a version that scans a
preview deployment against production.

## Scan a site

Honeyguide needs Node 22.22 or later. CI tests Node 22, 24 and 26.

```bash
npx honeyguide www.gov.uk
```

The report gives the score and the tier, the result of each check, and the fixes to start
with. Each `...` replaces lines of the full report:

```text
  https://www.gov.uk
  80.5 / 100 · Operable with friction
  37 checks · 5 page(s) sampled · 44 requests in 1.5s

  Core         75 / 75      15/15 checks passed
  Extended     4.5 / 25     2/11 applicable passed, 9 n/a
  Emerging     +1       explicit-ai-policy

  Discovery
    ✓ Site reachable over plain HTTP  https://www.gov.uk/ answered HTTP 200 with the Content-Type text/html; charset=utf-8
    ✓ Homepage is indexable  https://www.gov.uk/ has no robots directive
  ...
  Machine-readable content
    ✗ llms.txt guide  https://www.gov.uk/llms.txt answered HTTP 404
  ...
  Start with these
    1. The site has no llms.txt, so no file tells a model what you offer and where  [medium]
       Publish /llms.txt: a short Markdown file for language models that states what your site offers and where.
       First step: Create /llms.txt with an H1 that names your organisation, and a summary of one line.
```

![A terminal recording of the command npx honeyguide www.gov.uk. The report gives the score and the tier, then the result and the evidence of each check, then a list of corrections.](./docs/assets/cli-govuk.gif)

A scan sends about 47 GET requests, on up to 5 pages. Scan only sites that you operate or
that you may test. [docs/requests.md](./docs/requests.md) lists the requests, and
[SECURITY.md](./SECURITY.md) lists what the scanner refuses to do.

## The score

- **Core (75 points):** what every public site needs so that agents can reach and read it.
- **Extended (25 points):** llms.txt, structured data, OpenAPI, commerce and the agent
  protocols that the site declares. A check that does not apply is `n/a` and costs no
  points.
- **Emerging (up to +5):** standards that are too new to require.

The tiers are `agent-ready`, `operable`, `struggling` and `not-ready`. Some checks go
further than a crawler: the scanner fetches your homepage with the user agents of five
real agents, samples interior pages, and with `--probe` grades a live MCP server.
[docs/readiness.md](./docs/readiness.md) gives each check, its weight and the tier rules.

### Show the score in your README

After a text report, the CLI prints a badge with the score, for example:

```markdown
[![Honeyguide score: 89.5 / 100](https://img.shields.io/badge/honeyguide-89.5%2F100-brightgreen)](https://github.com/AccessibilityChecker-org/honeyguide)
```

The badge is a static image: run the scan again to update it. The colour follows the tier
(`agent-ready` green, `operable` yellow-green, `struggling` orange, `not-ready` red).

## Fix a check

`explain` prints the guidance of one check. `verify` runs that check only, and exits with
code 1 while it fails:

```bash
npx honeyguide explain llms-txt
npx honeyguide verify yoursite.com llms-txt
```

To fix checks with a coding assistant, give it the Markdown report. The report quotes the
site, so read [SECURITY.md](./SECURITY.md) first for a site that you do not trust.

```bash
npx honeyguide yoursite.com --format=markdown > report.md
```

## Run it in CI

```bash
npx honeyguide yoursite.com --fail-on=struggling          # exit 1 when struggling or worse
npx honeyguide preview.yoursite.com --baseline=main.json  # exit 1 when the score is lower
npx honeyguide yoursite.com --sarif > honeyguide.sarif    # a SARIF log
```

Each outcome has its own exit code, so a job can tell a low score from a site that did not
answer. [docs/cli.md](./docs/cli.md) lists the exit codes, the options and the formats.

`--json-file=<path>` and `--sarif-file=<path>` write the JSON report and the SARIF log to
files as well, so one scan gives a readable report, a baseline for the next run and a
code scanning upload.

### The GitHub Action

`uses: AccessibilityChecker-org/honeyguide@v1` runs one scan with the honeyguide version
of the action release.

| Input          | Default     | Meaning                                                                                                     |
| -------------- | ----------- | ----------------------------------------------------------------------------------------------------------- |
| `url`          | (required)  | The site to scan.                                                                                           |
| `fail-on`      | `not-ready` | Fail in this tier or worse (`operable`, `struggling`, `not-ready`), or below a score. `never` only reports. |
| `baseline`     |             | The JSON report of an earlier scan. The job fails when the score is lower.                                  |
| `sarif`        | `true`      | Send the findings to code scanning. Needs `security-events: write`.                                         |
| `format`       | `markdown`  | The job summary: `markdown` (the full report) or `json` (the score and the failed checks).                  |
| `node-version` | `24`        | The Node.js version of the scan.                                                                            |
| `dom`          | `false`     | Also run the DOM rules on the homepage.                                                                     |
| `ua-probes`    | `true`      | Fetch the homepage with the user agents of AI agents.                                                       |
| `args`         |             | More flags, for example `--deadline=90000`.                                                                 |

The outputs are `score`, `tier`, `exit-code`, `report-file` (the JSON report) and
`sarif-file`. Code scanning on a private repository needs GitHub Advanced Security: set
`sarif: 'false'` without it.

## Test the page itself

Browser agents read the accessibility tree, as screen readers do. The DOM rules find the
barriers in that tree that stop an agent, such as a `<div onclick>` button or a checkout
field with no `autocomplete`. They run on a real document and send no request:

```js
import { scanDom } from 'honeyguide';

const results = scanDom(document);
for (const violation of results.violations) {
  console.log(violation.honeyguide.agentImpact, violation.id, violation.nodes[0].target);
}
```

| Rule                                     | Agent impact | What it finds                                                                       |
| ---------------------------------------- | ------------ | ----------------------------------------------------------------------------------- |
| `honeyguide-nonsemantic-control`         | blocker      | `<div onclick>` used as a button, which the accessibility tree does not show        |
| `honeyguide-ambiguous-control-name`      | serious      | "click here" or an arrow alone: the control has a name that gives no information    |
| `honeyguide-disclosure-missing-expanded` | moderate     | a trigger of a popup or a menu with no `aria-expanded`                              |
| `honeyguide-input-missing-autocomplete`  | serious      | a checkout or identity field with no `autocomplete` token, which agents cannot fill |
| `honeyguide-canvas-no-fallback`          | moderate     | a `<canvas>` with content and no DOM or ARIA fallback                               |
| `honeyguide-pointer-only-interaction`    | moderate     | an action that only hover or drag can reach                                         |
| `honeyguide-agent-blocking-captcha`      | serious      | a CAPTCHA or bot-challenge widget on the task path                                  |
| `honeyguide-client-rendered-shell`       | serious      | an empty app shell, which agents without JavaScript cannot read                     |

[docs/rules/](./docs/rules/README.md) describes each rule. With axe-core, the adapter
`honeyguide/axe` adds the rules to your setup. axe-core is an optional peer dependency.

To test the page after its scripts ran, load the browser bundle in a live page:

```js
await page.addScriptTag({ path: require.resolve('honeyguide/browser-bundle') });
const results = await page.evaluate(() => window.Honeyguide.scanSerializable(document));
```

[examples/scan-url.js](./examples/scan-url.js) is a full example. From the command line,
`--dom` runs the rules on the homepage with jsdom 31 or later.

## Use it from code

```js
import { checkReadiness } from 'honeyguide/readiness';

const report = await checkReadiness('https://www.gov.uk');
console.log(report.score, report.tier);
```

| Import                      | Content                                                          |
| --------------------------- | ---------------------------------------------------------------- |
| `honeyguide`                | `scanDom`, the rule metadata and the error classes               |
| `honeyguide/readiness`      | `checkReadiness`, `scanOrigin`, `scanPage` and the check catalog |
| `honeyguide/rules`          | The rule registry                                                |
| `honeyguide/axe`            | The adapter for axe-core                                         |
| `honeyguide/browser`        | The entry point for a bundler that targets a browser             |
| `honeyguide/browser-bundle` | One browser script with no imports                               |

To scan a text file with one URL per line and save the results as CSV:

```bash
npm run build
npm run example:list -- sites.txt
```

The CSV contains the site, score, tier and failed check IDs. If a site cannot be
scanned, its error code is written in the `failed_checks` column and the next site
is still processed.

The [API reference](./docs/api/README.md) lists each export.

## Limits

Honeyguide finds what an agent needs. It does not prove that an agent can finish a task:
test that with a real agent.

To see where real agents actually get stuck on your site, AccessibilityChecker.org runs
them for you (a paid service). Honeyguide stays free and open source.

- The DOM rules are static analysis. They do not see event listeners, CSS `:hover` or
  JavaScript at runtime, so some rules report "needs review".
- The site scan only fetches. It does not see JSON-LD that JavaScript adds.

## More documentation

- [docs/readiness.md](./docs/readiness.md): the checks and the scoring.
- [docs/cli.md](./docs/cli.md): the commands, the formats and the exit codes.
- [docs/server-config.md](./docs/server-config.md): server config examples for the fixes.
- [docs/comparison.md](./docs/comparison.md): sample scores, and how Honeyguide compares
  with Lighthouse Agentic Browsing and Cloudflare's isitagentready.com.
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) and [SPEC.md](./SPEC.md): the design and
  the rule specification.

## Contributing

Rule proposals, reports of a false positive and new readiness checks are welcome. Give a
URL with a report of a wrong result, and we reproduce it. See
[CONTRIBUTING.md](./CONTRIBUTING.md) for the steps of a new check or rule, and
[ROADMAP.md](./ROADMAP.md) for the plans.

```bash
npm ci
npm run check   # typecheck, lint, format check, unused code, tests
```

## License

MIT, see [LICENSE](./LICENSE). Built by
[AccessibilityChecker.org](https://www.accessibilitychecker.org). axe-core is an optional
peer dependency. Only the `honeyguide/axe` adapter uses it. The package does not contain
axe-core and does not change it.
