# Honeyguide

Honeyguide tests if an AI agent can find, read and use a website. It gives a score from
0 to 100, the evidence for each check, and a correction for each check that fails.

```bash
npx honeyguide www.gov.uk
```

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

This is the output of a scan of www.gov.uk. Each `...` replaces lines of the full report.
This recording shows a full run of another scan:

![A terminal recording of the command npx honeyguide www.gov.uk. The report gives the score and the tier, then the result and the evidence of each check, then a list of corrections.](./docs/assets/cli-govuk.gif)

[![CI](https://github.com/AccessibilityChecker-org/honeyguide/actions/workflows/ci.yml/badge.svg)](https://github.com/AccessibilityChecker-org/honeyguide/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/honeyguide)](https://www.npmjs.com/package/honeyguide) [![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

With `--json`, the command prints the report as one JSON document. This sample shows some
fields of the report for www.gov.uk, and one of its 37 checks. The sample is from another
scan, so the time differs from the time in the text sample:

```bash
npx honeyguide www.gov.uk --json | jq '{site, score, tier, label, coverage, check: .checks[0]}'
```

```json
{
  "site": "https://www.gov.uk",
  "score": 80.5,
  "tier": "operable",
  "label": "Operable with friction",
  "coverage": {
    "checks": 37,
    "pagesSampled": 5,
    "unmeasured": 0,
    "requestsMade": 44,
    "bytesRead": 3590301,
    "elapsedMs": 813
  },
  "check": {
    "id": "http-accessibility",
    "name": "Site reachable over plain HTTP",
    "category": "discovery",
    "bucket": "core",
    "weight": 7,
    "impact": "high",
    "audiences": ["ai_search_visibility"],
    "standards": ["RFC 9110"],
    "wcag": null,
    "status": "pass",
    "evidence": "https://www.gov.uk/ answered HTTP 200 with the Content-Type text/html; charset=utf-8"
  }
}
```

Honeyguide needs Node 24 or later. CI tests it on Node 24 and Node 26. The browser bundle
(`dist/browser/honeyguide.js`) does not need Node.

## What Honeyguide tests

Browser agents (ChatGPT agent, Comet from Perplexity, Claude) read the accessibility
tree, the same layer that screen readers use. A barrier in the accessibility tree is then
a barrier for agents too. A site can also fail in places that accessibility tools do not
test:

- A WAF blocks the user agents of AI agents, and robots.txt allows them.
- An app shell renders nothing without JavaScript.
- An agent cannot load the cart.

Honeyguide is an MIT-licensed engine in TypeScript with two layers:

1. **Readiness audit** (`npx honeyguide`): 37 checks of the site, on up to 5 pages. Can
   an agent find, fetch and read the site? Does the site implement the agent protocols
   that it declares?
2. **DOM rules** (`import { scanDom }`): 8 rules that run on a real document and name the
   control that stops an agent. An adapter for axe-core is optional.

## The readiness audit

```bash
npx honeyguide yoursite.com                       # text report
npx honeyguide yoursite.com --json                # JSON report
npx honeyguide yoursite.com --format=markdown     # for a coding assistant
npx honeyguide yoursite.com --sarif               # SARIF 2.1.0, for a CI tool
npx honeyguide yoursite.com --dom                 # also run the DOM rules on the homepage (needs jsdom 31 or later)
npx honeyguide yoursite.com --probe               # also grade a live MCP server
npx honeyguide yoursite.com --fail-on=struggling  # exit 1 when struggling or worse
npx honeyguide yoursite.com --deadline=30000      # limit the time of the full scan
npx honeyguide yoursite.com --baseline=main.json  # exit 1 when the score is lower
npx honeyguide explain llms-txt                   # the guidance of one check
npx honeyguide verify yoursite.com llms-txt       # run one check, exit 1 while it fails
npx honeyguide --help                             # every flag
```

A default scan sends about 47 GET requests and no POST request.
[docs/requests.md](./docs/requests.md) lists each request, the limits of a scan, and the
flags that change them. Run the scanner on sites that you operate or that you have
permission to test. [SECURITY.md](./SECURITY.md) lists what the scanner refuses to do,
and the risks that it does not remove.

During a scan, the CLI shows the current step on one line of the terminal: the homepage,
the other files of the site, then each check by name. The progress line goes to stderr
only when stderr is a terminal. stdout gets only the report. A program gets the same steps from the `onProgress` option of `checkReadiness`
([docs/readiness.md](./docs/readiness.md#progress)).

### Exit codes

The CI gate compares the tier that the report shows, and the readable floor below is
part of that tier. `--fail-on=struggling` thus never fails a report that shows
`operable`. Give a number in place of a tier name for a score threshold. Without
`--fail-on`, the gate is `not-ready`: a site in that tier gives exit code 1.

Each outcome has its own exit code, so a CI job can tell a low score from a site that the
scanner could not read:

| Code | Meaning                                                                                                                      |
| ---- | ---------------------------------------------------------------------------------------------------------------------------- |
| 0    | The scan finished and the `--fail-on` gate passed.                                                                           |
| 1    | The `--fail-on` gate failed, or the score is lower than the score of the `--baseline` report. For `verify`: the check fails. |
| 2    | A wrong argument, a target that is not a domain or a URL, or a target that Honeyguide does not scan (a private address).     |
| 20   | The site gave no answer: DNS, connection, timeout, or HTTP 429 on the homepage.                                              |
| 21   | The site blocked the scanner: HTTP 401 or 403, a bot challenge, or a consent or login page on another site. No score.        |
| 22   | The scan did not finish: the deadline, a budget, or an internal error.                                                       |
| 130  | The user stopped the scan with Ctrl-C (SIGINT).                                                                              |

Codes 20 to 22 and 130 print the reason on stderr, and the error code when the error has
one. They print no report. The one exception is a `--dom` phase that a limit stops: the command then prints
the report with `dom.stopped`, and the exit code is 22. 130 is 128 plus the signal
number, the code that a shell gives for a command that SIGINT stops.

With `--json`, stdout gets one JSON document and nothing else, whatever the exit code.
Codes 0 and 1 give the report, and so does code 22 after a `--dom` phase that a limit
stopped. Each other code gives an error document, and stderr gets the text for a person.
This is the error document for a private address, with exit code 2:

```bash
npx honeyguide http://10.0.0.1 --json
```

```json
{
  "error": {
    "code": "URL_REFUSED",
    "message": "will not scan http://10.0.0.1: refusing to fetch 10.0.0.1: it resolves to 10.0.0.1, which is a private address",
    "reason": "non-public-address"
  }
}
```

A report never has the key `error`. An error document has no other key, so it has no
`score`. `code` is stable: a code of the [Errors table](docs/readiness.md#errors), or
`INTERNAL_ERROR` for a failure that is not a scan error. `message` is for a person, and
its text can change. Some codes add fields:

| `code`               | Fields                                                                  |
| -------------------- | ----------------------------------------------------------------------- |
| `TARGET_BLOCKED`     | `access` (`challenged` or `forbidden`), `status`, `vendor` (or `null`). |
| `TARGET_UNREACHABLE` | `access` (`unreachable`) and `kind`, when the homepage gave no answer.  |
| `URL_REFUSED`        | `reason`, for example `non-public-address`.                             |

`kind` is `dns`, `network`, `timeout` or `rate-limited`. A wrong argument gives the
error document when `--json` is one of the arguments. `--help` prints the usage text
and no JSON.

### A report for a coding assistant

```bash
npx honeyguide yoursite.com --format=markdown > report.md
```

`--format=markdown` prints the report as one Markdown document: the score, the result
and the evidence of each check, and the fix steps of each check that fails. Use it when
you give the report to a coding assistant.

The evidence quotes the scanned site, and a site can put an instruction in its text. So
each text that the site controls is in a code block of its own: the evidence, the
warnings, the URLs and the MCP fields. A quote is one line of 200 characters at most,
and a longer text ends with `…`. A backtick, a line break, a control character and each
character that a person does not see become a visible escape, such as `\x60`, `\n` and
`\u202e`. The text around the code blocks is text of Honeyguide. The report starts and
ends with a note that the quoted text is data.

A code block does not stop a model from following the text in it. Read
[SECURITY.md](./SECURITY.md) before you give a report of a site that you do not trust to
an assistant that runs commands.

### A SARIF log for a CI tool

```bash
npx honeyguide yoursite.com --dom --sarif > honeyguide.sarif
```

`--sarif` prints the report as one [SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/sarif-v2.1.0-errata01-os-complete.html)
log. The log has one rule for each check, and one result for each check that fails or
passes in part. A check that fails has the level `error` when its impact is high, and
`warning` when it is not. A check that passes in part has the level `note`. With `--dom`,
the log also has one result for each element that breaks a DOM rule, with the CSS path of
the element as a logical location. For one rule, the log lists 100 elements at most, and
stops when the paths have 16,384 characters. When the log cuts the list, a notification
gives the full count. A DOM rule that threw gets a `warning` notification with the number
of nodes that it did not test.

A finding is about a URL, and not about a file of your repository. Each location is a
URI relative to the origin of the site, such as `./` for the homepage, and
`originalUriBaseIds.SITE` gives the origin. The message of a result is the evidence of
the check, which quotes the scanned site.

`--format` takes `text` (the default), `json` (the same as `--json`), `markdown` and
`sarif` (the same as `--sarif`). The exit codes are the same for each format. When a run
gives no report, `text`, `markdown` and `sarif` print nothing on stdout, and `json` prints
the error document. `--json` or `--sarif` with another format is a wrong argument (exit
code 2).

### Fix one check: `explain` and `verify`

```bash
npx honeyguide explain llms-txt                # what the check tests, and how to fix it
npx honeyguide verify yoursite.com llms-txt    # run that check only
```

`honeyguide explain <check-id>` prints the guidance of one check: the problem, why it
matters to an agent, the fix steps, an example, and the standard. It sends no request.
The check ids are the `id` values of the report. An id that no check has gives exit code 2
and the list of ids. `--json` gives the same content as one JSON document.

`honeyguide verify <domain-or-url> <check-id>` runs one check on the homepage and gives
the result that a full scan gives for that check. It first sends the request for the
homepage only. A check that reads only that page, such as `heading-hierarchy` or
`json-ld`, has its result after that one request. A check that needs another file of the
site, such as `llms-txt` or `sitemap`, then runs after the requests of a full scan. The
output states the request count.

| Code     | `verify` result                                                       |
| -------- | --------------------------------------------------------------------- |
| 0        | The check passes, or it does not apply to the site (`na`).            |
| 1        | The check fails, or it passes in part (`partial`).                    |
| 2        | A wrong argument: an unknown check id, or an option of the full scan. |
| 20 to 22 | As for a scan. 22 is also a check that the scan could not measure.    |
| 130      | The user stopped the command.                                         |

`verify` takes `--json`, `--timeout`, `--deadline`, `--no-ua-probes` and
`--allow-private-addresses`. With `--json`, stdout gets one document with `site`,
`finalUrl`, `check` (as in the report) and `requestsMade`, or the error document above.
To scan a site that has the host name `explain` or `verify`, give it as a URL:
`honeyguide https://verify`.

### Compare with an earlier scan

```bash
npx honeyguide yoursite.com --json > main.json            # the report to compare with
npx honeyguide preview.yoursite.com --baseline=main.json  # in the CI job of a change
```

`--baseline` compares the scan with the `--json` report in the file. The command prints
the score change and each check that has another status, and exits with code 1 when the
score is lower. With `--json`, the report has the comparison under `baseline`: `score`
(the score of the file), `scoreChange`, and `checks` with `id`, `from` and `to`. Without
the option, `baseline` is `null`. The two reports can be of different URLs, such as the
live site and a preview deployment.

Each report has a `scoringVersion`. The number increases when a weight, a point total, a
tier threshold or the pass condition of a check changes, because an update of Honeyguide
can then change a score with no change on the site. `--baseline` refuses a report with
another scoring version, or with none. The command then sends no request and exits with
code 2. Make a new report for the baseline after such an update.

A check that the scan could not measure counts as zero. A scan that the deadline stops
early can thus give a lower score than the baseline.

### Scoring

The score is from 0 to 100 and has three parts:

- Core (75 points): what each public site needs, so that agents can reach it and read
  it.
- Extended (25 points): surfaces that are specific to agents, such as llms.txt,
  structured data, OpenAPI and commerce protocols. A check that does not apply to your
  site is `n/a` and does not lower the score.
- Emerging (up to +5): credit for standards that are too new to require.

The score gives a tier: `agent-ready`, `operable`, `struggling` or `not-ready`. One rule
changes the tier, the readable floor. A site is never below `operable` when these checks
pass: `http-accessibility`, `agent-ua-reachability`, `redirect-hygiene`, and
`server-rendered-content` (pass or partial). This is also true when the site has little
metadata and no protocol surfaces. A tier describes what agents can do, and an agent can use a site that it can
read. Hacker News is an example.

Each check reports an `impact` (`high`, `medium` or `low`), the audiences that it
applies to, and the standards that it measures against. A check that fails or partly
passes also has a `problem` sentence, and `guidance` with correction steps in order and
examples that you can copy. [docs/readiness.md](./docs/readiness.md) gives each check,
its weight, the thresholds and the meaning of the severity levels. If you do not agree
with a weight, open an issue.

Some checks that a crawler does not do:

- **Measured reachability.** The scanner fetches your homepage with the user agents of
  five agents that fetch for a person (ChatGPT-User, Claude-User, Perplexity-User,
  Google-Agent and meta-externalfetcher), and compares each answer with a baseline fetch.
  An allow rule in robots.txt has no effect if the WAF answers 403 to the same user
  agents. The requests do not come from the IP addresses of those providers.
- **Sample of interior pages.** This finds a site where the server renders only the
  homepage.
- **Quality of llms.txt, and not only its presence.** The index format, code fences in
  pairs, and links that give content.
- **API contract checks.** The presence of OpenAPI, in JSON or YAML, and its quality for
  function calls (operationId, descriptions, typed error responses), OAuth discovery,
  scopes that a machine can read, and JSON error responses.
- **Commerce.** UCP and ACP discovery, and a `/cart` page that the server renders.
- **Quality of a live MCP server** (`--probe` only). The scanner opens a real MCP session
  and grades the contract: tool descriptions, parameter schemas, naming, error handling
  and resources. It also scans the tool definitions for prompt injection.

### As a library

```js
import { checkReadiness } from 'honeyguide/readiness';

const report = await checkReadiness('https://www.gov.uk');
console.log(report.score, report.tier);
```

To scan many pages of one site, call `scanOrigin` one time and `scanPage` for each page.
[docs/requests.md](./docs/requests.md#many-pages-of-one-site) has the example.

## The DOM rules

The readiness audit reads the raw HTML from the server. The DOM rules run on a real
document (in a browser, in jsdom or in Playwright) and report the nodes with a barrier:

```js
import { scanDom } from 'honeyguide';

const results = scanDom(document); // synchronous, no network
for (const violation of results.violations) {
  const { agentImpact, remediation } = violation.honeyguide;
  console.log(agentImpact, violation.id, violation.nodes[0].target, remediation);
}
```

A rule that throws on a node does not stop the scan. The node is in no result list, and
`results.errors` has one entry with the `ruleId`, the `target` and the `errorName`. A rule
whose selector or `matches` throws gets one entry with `target: null`. A rule that threw on all
of its candidates is in `errors` only, not in `inapplicable`, because `inapplicable` says
that a rule found no candidates. An empty `errors` list means that no rule threw. `enrich()` reads and
validates the `errors` of its input, and gives `errors: []` for axe results. An entry with
no `errorName`, or an empty one, gets the name `Error`, as in the results of the engine.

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

The package has these entry points:

| Import                      | Content                                                          |
| --------------------------- | ---------------------------------------------------------------- |
| `honeyguide`                | `scanDom`, the rule metadata and the error classes               |
| `honeyguide/readiness`      | `checkReadiness`, `scanOrigin`, `scanPage` and the check catalog |
| `honeyguide/rules`          | The rule registry                                                |
| `honeyguide/axe`            | The adapter for axe-core                                         |
| `honeyguide/browser`        | The entry point for a bundler that targets a browser             |
| `honeyguide/browser-bundle` | One browser script with no imports                               |

The [API reference](./docs/api/README.md) lists each exported name of these entry points.

### Running the rules in a real browser

The package contains the rules as one browser script with no imports. To run them in a
live page, you need two lines:

```js
await page.addScriptTag({ path: require.resolve('honeyguide/browser-bundle') });
const results = await page.evaluate(() => window.Honeyguide.scanSerializable(document));
```

`scanSerializable` returns only values that `page.evaluate` can return, `errors` included. The bundle
contains `dom-accessibility-api` and no other library. It does not use Node, and it does
not contain the readiness audit, so it cannot send a network request from a page. A
working example is in [examples/scan-url.js](./examples/scan-url.js).

The generated reference of the rules is in [docs/rules/](./docs/rules/README.md). The
rules do not repeat the rules of WCAG tools. They cover the failures that are specific to
agents and that accessibility tools do not report. Each finding has an `agentImpact`
severity: `blocker`, `serious`, `moderate` or `advisory`. If you run axe-core, the
adapter `honeyguide/axe` adds the rules to your setup with one line. axe-core is an
optional peer dependency, and the package does not contain it.

## Validated against real agents

The maintainers tested each DOM rule on a corpus of real browser-agent runs on 108 live
e-commerce sites (324 DOM snapshots of purchase attempts). After a corpus scan of 85
store homepages, the maintainers removed one rule that gave more than 1,000 findings on
one page. On the agent
runs, `disclosure-missing-expanded` reports needs-review, and `input-missing-autocomplete`
reports a violation only in checkout and address forms.
[docs/validation.md](./docs/validation.md) gives the method. A new rule must pass the
same test: evidence of the behavior of a real agent.

## Limitations

The DOM rules are static analysis. They cannot see `addEventListener` handlers, CSS
`:hover` behavior, or JavaScript at runtime. For that reason some rules report
needs-review and not a violation. `honeyguide --dom` reads the homepage HTML and its
external style sheets with jsdom 31 or later, in a child process, as a 1024 by 768 screen
with scripts off. On 56 real pages it gives the findings that Chrome gives for the same
bytes, except for 1 finding on 1 page. It follows an `@import` rule in a sheet of the
page, and not in an imported sheet.

`dom.errors` lists each DOM rule that threw, with its `id` and a `count` of errors. The text
and Markdown reports give the same rule ids and counts. The field is absent when no rule threw.

`dom.unreadStyleSheets` is the number of sheets that the scan could not read. The scan
still reports a control that such a sheet hides, and it does not see a pointer cursor from
such a sheet.
A sheet that a script loads is not read. For the page as a user gets it, load
`honeyguide/browser-bundle` in a browser.

The readiness audit only fetches. It does not see JSON-LD that JavaScript adds. It uses
heuristics to decide if a site has an API surface or a commerce surface, and the evidence
strings say what the scanner detected and what it did not detect. Honeyguide finds
conditions that are necessary for an agent to operate a site. They are not sufficient.
The final test is a real agent that does the tasks of your site.

## More documentation

- [docs/api/](./docs/api/README.md): the API reference, with each exported name and its
  declaration.
- [docs/readiness.md](./docs/readiness.md): each check, the scoring model, the options
  and the errors.
- [docs/requests.md](./docs/requests.md): each request that the scanner sends.
- [docs/server-config.md](./docs/server-config.md): config examples for Nginx, Apache,
  Caddy, Vercel, Netlify, Cloudflare and Shopify.
- [docs/rules/](./docs/rules/README.md): the reference of the DOM rules.
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md): the layout of the code and the design
  choices.
- [docs/comparison.md](./docs/comparison.md): sample scores, a comparison with the
  Agentic Browsing category of Lighthouse, and what Honeyguide does not test.
- [SPEC.md](./SPEC.md): the specification of the rules.
- [docs/adding-a-check.md](./docs/adding-a-check.md): the steps for a new readiness
  check.

## Contributing

Rule proposals, reports of a false positive and new readiness checks are welcome. Give a
URL with a report of a wrong result; the maintainers reproduce each one. See
[CONTRIBUTING.md](./CONTRIBUTING.md) for the steps of a new check or rule. The roadmap is
in [ROADMAP.md](./ROADMAP.md).

```bash
npm ci
npm run check   # typecheck, lint, format check, unused code, tests
```

## License

MIT, see [LICENSE](./LICENSE). Built by
[AccessibilityChecker.org](https://www.accessibilitychecker.org).
axe-core is an optional peer dependency. Only the `honeyguide/axe` adapter uses it. The
package does not contain axe-core and does not change it.
