# Honeyguide

[![CI](https://github.com/AccessibilityChecker-org/honeyguide/actions/workflows/ci.yml/badge.svg)](https://github.com/AccessibilityChecker-org/honeyguide/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/honeyguide)](https://www.npmjs.com/package/honeyguide) [![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

AI agents now visit your website for people: they search it, read it, and try to buy from
it. Honeyguide tests the conditions that an agent needs on your site, and tells you what
to fix. It scans a site, gives a score from 0 to 100, shows the evidence for each check,
and gives a correction for each check that fails.

A site can look open and still stop many agents. For example, robots.txt allows the AI
user agents, but the WAF answers HTTP 403 to the same user agents. Or the server sends
an empty app shell, so an agent without JavaScript reads nothing. A browser test with
your own user agent does not show either problem.

## Scan a site

Honeyguide needs Node 24 or later. The maintainers test it on Node 24 and Node 26. Give it
a domain or a URL:

```bash
npx honeyguide www.gov.uk
```

The report starts with the score and its tier, a name for the score range. Then it gives
the result and the evidence of each check, and ends with the corrections to start with.
This is a part of the report for www.gov.uk. Each `...` replaces lines of the full report:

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

This recording shows a full run of another scan:

![A terminal recording of the command npx honeyguide www.gov.uk. The report gives the score and the tier, then the result and the evidence of each check, then a list of corrections.](./docs/assets/cli-govuk.gif)

A default scan sends about 47 GET requests and no POST request, on up to 5 pages.
[docs/requests.md](./docs/requests.md) lists each request and the limits of a scan. Scan
only the sites that you operate or that you have permission to test.
[SECURITY.md](./SECURITY.md) lists what the scanner refuses to do, and the risks that it
does not remove.

## What the score means

The score has three parts. Core (75 points) is what each public site needs, so that agents
can reach it and read it. Extended (25 points) covers the files and protocols that agents
use, such as llms.txt, structured data, OpenAPI and commerce protocols. These checks also
test if the site implements the agent protocols that it declares. A check that does not
apply to your site is `n/a`, and it does not lower the score. Emerging (up to +5) gives
credit for standards that are too new to require.

The score gives a tier: `agent-ready`, `operable`, `struggling` or `not-ready`. A tier
describes what an agent can do, and an agent can use a site that it can read. So a site is
never below `operable` when it passes `http-accessibility`, `agent-ua-reachability`,
`redirect-hygiene`, and `server-rendered-content` (pass or partial). This is also true for
a site with little metadata and no agent protocols, such as Hacker News. This rule is the
readable floor.

Some checks go further than a search crawler:

- **Measured reachability.** The scanner fetches your homepage with the user agents of
  five agents that fetch for a person (ChatGPT-User, Claude-User, Perplexity-User,
  Google-Agent and meta-externalfetcher), and compares each answer with a baseline fetch.
  The requests do not come from the IP addresses of those providers.
- **A sample of interior pages.** This finds a site where the server renders only the
  homepage.
- **The quality of llms.txt, and not only its presence.** The index format, code fences
  in pairs, and links that give content.
- **API contract checks.** The presence of OpenAPI, in JSON or YAML, and its quality for
  function calls (operationId, descriptions, typed error responses), OAuth discovery,
  scopes that a machine can read, and JSON error responses.
- **Commerce.** UCP and ACP discovery, and a `/cart` page that the server renders.
- **The quality of a live MCP server** (`--probe` only). The scanner opens a real MCP
  session and grades the contract: tool descriptions, parameter schemas, naming, error
  handling and resources. It also scans the tool definitions for prompt injection.

The maintainers chose each weight and threshold. Each report has a `scoringVersion`, and
the number increases when a weight or a threshold changes.
[docs/readiness.md](./docs/readiness.md) gives each check, its weight, the thresholds and
the severity levels. If you do not agree with a weight, open an issue.

## Fix a check

Each check that fails or passes in part has a problem sentence and correction steps in
order. When you work on one check, you do not need the full scan. `explain` prints the
guidance of a check and sends no request. `verify` runs that check only, and exits with
code 1 while it fails:

```bash
npx honeyguide explain llms-txt
npx honeyguide verify yoursite.com llms-txt
```

To fix the checks with a coding assistant, give it the report as Markdown. The report
puts each text that the site controls in a code block, but a code block does not stop a
model from following the text in it. Read [SECURITY.md](./SECURITY.md) before you give
the report of a site that you do not trust to an assistant that runs commands.

```bash
npx honeyguide yoursite.com --format=markdown > report.md
```

## Run it in CI

When a site is ready, a change can still break it. A CI job can stop that change. Each
outcome has its own exit code, so the job can tell a low score from a site that the
scanner could not read:

```bash
npx honeyguide yoursite.com --fail-on=struggling             # exit 1 when struggling or worse
npx honeyguide preview.yoursite.com --baseline=main.json     # exit 1 when the score is lower
npx honeyguide yoursite.com --sarif > honeyguide.sarif       # a SARIF log for a CI tool
```

Code 0 means that the scan finished and passed the gate. Code 1 means that the tier is at
or below the `--fail-on` tier (default `not-ready`), or that the score is lower than the
`--baseline` score. Code 2 is a wrong argument, or a target that Honeyguide does not scan.
Code 20 means that the site gave no answer, code 21 that it blocked the scanner, and code
22 that the scan did not finish. A `--dom` phase that a limit stops also gives code 22,
with a report. With `--json`, stdout gets one JSON document for each outcome: the report,
or an error document. [docs/cli.md](./docs/cli.md) gives each option, each output format,
each exit code and the error document.

## Test the page as an agent sees it

Browser agents (ChatGPT agent, Comet from Perplexity, Claude) read the accessibility tree,
the same layer that screen readers use. So a barrier in that tree stops an agent too. The
scan reads only the raw HTML from the server, but a barrier can be in the page itself: a
`<div onclick>` that the accessibility tree does not show, or a checkout field that an
agent cannot fill.

The DOM rules run on a real document, in a browser, in jsdom or in Playwright. They send
no request:

```js
import { scanDom } from 'honeyguide';

const results = scanDom(document); // synchronous, no network
for (const violation of results.violations) {
  const { agentImpact, remediation } = violation.honeyguide;
  console.log(agentImpact, violation.id, violation.nodes[0].target, remediation);
}
```

The 8 rules do not repeat the rules of WCAG tools. They cover the failures that are
specific to agents and that accessibility tools do not report. Each finding has an
`agentImpact` severity: `blocker`, `serious`, `moderate` or `advisory`.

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

A rule that throws on a node does not stop the scan: `results.errors` lists the failure
([SPEC.md](./SPEC.md#4-result-types)). [docs/rules/](./docs/rules/README.md) is the
reference of each rule. If you run axe-core, the adapter `honeyguide/axe` adds the rules
to your setup with one line. axe-core is an optional peer dependency, and the package
does not contain it.

To see the page as a user gets it, after its scripts ran, run the rules in a live page.
The package contains them as one browser script with no imports, so you need two lines:

```js
await page.addScriptTag({ path: require.resolve('honeyguide/browser-bundle') });
const results = await page.evaluate(() => window.Honeyguide.scanSerializable(document));
```

`scanSerializable` returns only values that `page.evaluate` can return, `errors` included.
The bundle (`dist/browser/honeyguide.js`) contains `dom-accessibility-api` and no other
library. It does not use Node, and it does not contain the site scan, so it cannot send a
network request from a page. [examples/scan-url.js](./examples/scan-url.js) is a working
example. To run the rules on the homepage from the command line, add `--dom` to a scan. It
needs jsdom 31 or later.

## Use it from code

The scan is also a library:

```js
import { checkReadiness } from 'honeyguide/readiness';

const report = await checkReadiness('https://www.gov.uk');
console.log(report.score, report.tier);
```

To scan many pages of one site, call `scanOrigin` one time and `scanPage` for each page.
[docs/requests.md](./docs/requests.md#many-pages-of-one-site) has the example. The package
has these entry points, and the [API reference](./docs/api/README.md) lists each exported
name:

| Import                      | Content                                                          |
| --------------------------- | ---------------------------------------------------------------- |
| `honeyguide`                | `scanDom`, the rule metadata and the error classes               |
| `honeyguide/readiness`      | `checkReadiness`, `scanOrigin`, `scanPage` and the check catalog |
| `honeyguide/rules`          | The rule registry                                                |
| `honeyguide/axe`            | The adapter for axe-core                                         |
| `honeyguide/browser`        | The entry point for a bundler that targets a browser             |
| `honeyguide/browser-bundle` | One browser script with no imports                               |

## How the rules were tested

The maintainers tested each DOM rule on a corpus of real browser-agent runs on 108 live
e-commerce sites (324 DOM snapshots of purchase attempts). After a corpus scan of 85
store homepages, the maintainers removed one rule that gave more than 1,000 findings on
one page. On the agent runs, `disclosure-missing-expanded` reports needs-review, and
`input-missing-autocomplete` reports a violation only in checkout and address forms.
[docs/validation.md](./docs/validation.md) gives the method. A new rule must pass the
same test: evidence of the behavior of a real agent.

## What Honeyguide cannot see

Honeyguide finds conditions that are necessary for an agent to operate a site. They are
not sufficient, so the final test is a real agent that does the tasks of your site.

- The DOM rules are static analysis. They cannot see `addEventListener` handlers, CSS
  `:hover` behavior, or JavaScript at runtime. That is why some rules report
  needs-review and not a violation.
- `honeyguide --dom` reads the homepage HTML and its external style sheets with jsdom, in
  a child process, as a 1024 by 768 screen with scripts off. On 56 real pages it gives the
  findings that Chrome gives for the same bytes, except for 1 finding on 1 page. It
  follows an `@import` rule in a sheet of the page, and not in an imported sheet. It does
  not read a sheet that a script loads.
- The site scan only fetches. It does not see JSON-LD that JavaScript adds. It uses
  heuristics to decide if a site has an API surface or a commerce surface, and the
  evidence says what the scanner detected and what it did not detect.

## Next steps

1. Scan your site, and fix the first item under "Start with these".
   [docs/server-config.md](./docs/server-config.md) has config examples for Nginx,
   Apache, Caddy, Vercel, Netlify, Cloudflare and Shopify.
2. Run `verify` for that check until it passes.
3. Add `--fail-on` or `--baseline` to the CI job of your site.

[docs/readiness.md](./docs/readiness.md) gives each check, the scoring model, the
options and the errors. [docs/cli.md](./docs/cli.md) gives the commands, the output
formats and the exit codes. The [docs](./docs/) folder also has
[the request list](./docs/requests.md), [the architecture](./docs/ARCHITECTURE.md) of
the TypeScript code, and the steps for [a new readiness check](./docs/adding-a-check.md).
[docs/comparison.md](./docs/comparison.md) has sample scores, a comparison with the
Agentic Browsing category of Lighthouse, and what Honeyguide does not test.
[SPEC.md](./SPEC.md) is the specification of the rules.

## Contributing

Rule proposals, reports of a false positive and new readiness checks are welcome. Give a
URL with a report of a wrong result, and the maintainers reproduce it. See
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
