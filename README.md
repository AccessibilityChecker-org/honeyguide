# Honeyguide

**Can an AI agent actually find, read, and use your website?**

```bash
npx honeyguide yoursite.com
```

[![CI](https://github.com/AccessibilityChecker-org/honeyguide/actions/workflows/ci.yml/badge.svg)](https://github.com/AccessibilityChecker-org/honeyguide/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/honeyguide)](https://www.npmjs.com/package/honeyguide) [![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

A few seconds later you get a scored report. This is a real scan of github.com:

![honeyguide CLI report for github.com: 80.4/100, Operable with friction, 37 checks over 5 pages. Core 70.5/75, extended 7.9/25, emerging +2. Passing checks for AI-agent reachability, honest 404s and llms.txt quality. Failing JSON-LD structured data and OpenAPI specification.](./docs/assets/cli-github.svg)

Every check comes with evidence (what was actually observed) and a fix you can paste into
a ticket.

Honeyguide needs Node 24 or later. CI tests it on Node 24 and Node 26. The browser bundle
(`dist/browser/honeyguide.js`) does not need Node.

---

## Why

AI agents are becoming a real audience for websites. Browser agents (ChatGPT agent,
Perplexity's Comet, Claude) navigate by reading the accessibility tree, the same layer
screen readers use. So sites break for agents where they break for blind users, and also
in a bunch of new places nothing was testing: WAFs that block agent user-agents while
robots.txt says welcome, app shells that render nothing without JavaScript, carts that
agents can't load.

A honeyguide is a real bird (_Indicator indicator_) that leads humans to wild beehives.
That's roughly the job description of good markup and agent infrastructure: guide a
traveler that can't see from your homepage to checkout.

Honeyguide is an MIT-licensed engine written in TypeScript, built on the reference
parsers for what it reads (listed under _Design choices_), with types generated from the
source rather than hand-maintained. Two layers:

1. **Readiness audit** (`npx honeyguide`): 37 site-level checks over up to 5 pages. Can an
   agent find, fetch, and read the site, and does the site speak the agent protocols it
   claims to?
2. **DOM rules** (`import { scanDom }`): 8 element-level rules that run against a real
   document and name the exact control that will strand an agent. Optional adapter for
   axe-core setups.

## The readiness audit

```bash
npx honeyguide yoursite.com                       # pretty report
npx honeyguide yoursite.com --json                # machine-readable
npx honeyguide yoursite.com --format=markdown     # for a coding assistant
npx honeyguide yoursite.com --probe               # + live MCP server quality suite
npx honeyguide yoursite.com --fail-on=struggling  # exit 1 when struggling or worse
npx honeyguide yoursite.com --deadline=30000      # bound the whole scan
npx honeyguide yoursite.com --baseline=main.json  # exit 1 when the score is lower
npx honeyguide explain llms-txt                   # the guidance of one check
npx honeyguide verify yoursite.com llms-txt       # run one check, exit 1 while it fails
npx honeyguide --help                             # every flag
```

During a scan, the CLI shows the current step on one line of the terminal: the homepage,
the other files of the site, then each check by name. The line goes to stderr and only
when stderr is a terminal, so a pipe, a log file and the `--json` document stay as they
are. A program gets the same steps from the `onProgress` option of `checkReadiness`
([docs/readiness.md](./docs/readiness.md#progress)).

The CI gate compares the tier the report actually shows, including the readable floor
below, so `--fail-on=struggling` never fails a report the tool itself called `operable`.
Pass a number instead of a tier name for a score threshold.

Each outcome has its own exit code, so a CI job can tell a low score from a site that the
scanner could not read:

| Code | Meaning                                                                                                                      |
| ---- | ---------------------------------------------------------------------------------------------------------------------------- |
| 0    | The scan finished and the `--fail-on` gate passed.                                                                           |
| 1    | The `--fail-on` gate failed, or the score is lower than the score of the `--baseline` report. For `verify`: the check fails. |
| 2    | A wrong argument, or a target that Honeyguide does not scan (a private address).                                             |
| 20   | The site gave no answer: DNS, connection, timeout, or HTTP 429 on the homepage.                                              |
| 21   | The site blocked the scanner: HTTP 401 or 403, a bot challenge, or a consent or login page on another site. No score.        |
| 22   | The scan did not finish: the deadline, a budget, or an internal error.                                                       |
| 130  | The user stopped the scan with Ctrl-C (SIGINT).                                                                              |

Codes 20 to 22 and 130 print the reason and the error code on stderr, and print no
report. The one exception is a `--dom` phase that a limit stops: the command then prints
the report with `dom.stopped`, and the exit code is 22. 130 is 128 plus the signal
number, the code that a shell gives for a command that SIGINT stops.

With `--json`, stdout holds exactly one JSON document, whatever the exit code. Codes 0
and 1 give the report, and so does code 22 after a `--dom` phase that a limit stopped.
Each other code gives an error document, and stderr keeps the
text for a person:

```json
{
  "error": {
    "code": "TARGET_BLOCKED",
    "message": "could not scan https://shop.example: the site answered the scanner with ...",
    "access": "challenged",
    "status": 403,
    "vendor": "Cloudflare"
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

`--format` takes `text` (the default), `json` (the same as `--json`) and `markdown`. The
exit codes are the same for each format. When a run gives no report, `text` and
`markdown` print nothing on stdout, and `json` prints the error document. `--json`
with another format is a wrong argument (exit code 2).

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
`--allow-private-addresses`. With `--json`, stdout holds one document with `site`,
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

**Scoring.** One score, 0-100, three parts. Core (75 pts) is what every public site needs
for agents to reach and read it. Extended (25 pts) is agent-specific surfaces: llms.txt,
structured data, OpenAPI, commerce protocols. A check that doesn't apply to your site is
`n/a` and doesn't count against you. Emerging (up to +5) is credit for standards too new
to require.

The score maps to a tier: `agent-ready`, `operable`, `struggling`, `not-ready`. One
special rule, the readable floor: a site that's reachable and server-rendered never rates
below `operable`, no matter how bare its metadata and protocol surfaces. Tiers describe
behavior, and an agent can use a site it can read. Hacker News is the canonical case.

Every check reports an `impact` (high / medium / low), which audiences it affects, the
standards it measures against, and, when it fails or partly passes, a `problem` sentence and
`guidance` with ordered fix steps and copyable examples. Weights, thresholds and what the
severity levels mean live in [docs/readiness.md](./docs/readiness.md). Scoring is
editorial in every tool of this kind; ours is at least published and arguable. Open an
issue against any weight.

Some checks you won't find in a crawler:

- **Behavioral reachability.** Fetches your homepage _as_ the assistant agents
  ChatGPT-User, Claude-User and Perplexity-User and compares to a baseline fetch. A
  robots.txt allow means nothing if the WAF 403s the same user agents. The requests do
  not come from the IP addresses of those providers.
- **Interior-page sampling.** Catches sites that server-render only the front door.
- **llms.txt quality, not just presence.** Index format, balanced code fences, and whether
  the links in it actually resolve to content.
- **API contract checks.** OpenAPI presence and function-calling quality (operationId,
  descriptions, typed error responses), OAuth discovery, machine-readable scopes, JSON
  error responses.
- **Commerce.** UCP/ACP discovery, and whether `/cart` renders server-side.
- **Live MCP quality** (`--probe` only). Opens a real MCP session and grades the contract:
  tool descriptions, parameter schemas, naming, error handling, resources, plus a
  prompt-injection scan of the tool definitions.

### What the scanner sends to your site

A default scan makes about 45 GET requests, plus one more per redirect hop, capped at 6
in flight and retried once on a transient network error: the homepage (plus one
content-negotiation variant and three fetches with real AI agent user-agent strings,
each reading only enough to recognise a challenge page; disable those with
`--no-ua-probes`), robots.txt, the sitemap (the first 3 that robots.txt declares, else
/sitemap.xml, up to 3 files below an index on 2 levels, and 3 of the listed URLs on the site),
one deliberately nonexistent path (soft-404 probe), up to 4 interior pages, the about,
contact and privacy pages (the page the homepage links to first, then /about, /contact
and /privacy, then their `-us` / `-policy` variants, then /about, /contact or /privacy
under the homepage locale such as `/en-US/about`, each only when the one before gives no
page with content; a linked page that is also an interior sample is fetched once),
/pricing, /cart, 22 well-known documents (llms.txt, AGENTS.md, OpenAPI, MCP, OAuth, UCP,
and friends), and up to 3 API descriptions that the homepage names in a `Link` header
with `rel="service-desc"` or `rel="describedby"`. A failed response is read to 256 KB at
most, since nothing is graded on a 404 page's content. Everything goes out in one wave,
so a scan of a responsive site takes a few seconds.

**When the homepage redirects** (to `www`, to HTTPS, to a locale path or to a country
domain), the scan reads the site where the homepage landed. Every request after the
homepage goes to that host, except the AI user-agent probes, which start at the URL you
gave. Under `--probe`, the MCP session follows a redirect to `www.` or to HTTPS only; it
goes to another site only when you name that host. The report names the landing place
as `finalUrl`, and the CLI prints it under the site. A redirect can depend on the
location of the scanner: when two scans of one site differ, compare `finalUrl` first.

Two results differ after a redirect to another site. A consent or login page gives no
report: when the final URL carries a URL of your site as the place to return to, the
scan stops with `TARGET_BLOCKED` and sends no more requests. When the final host has no
`/about`, `/contact` or `/privacy` page with content, the scan asks the host in
your URL for it (at most 7 more requests). A page counts when it stays on your host and
is not the page that your host gives for a missing path.

`--dom` adds one GET for the home page and one GET for each style sheet that the page
names, plus one for each redirect hop. On 56 measured pages the sheets are 3 requests for
the median page, 19 or fewer for 9 pages of 10, and 93 for the largest. The limits are
100 sheets, 4 MiB for one sheet, 8 MiB for all sheets of a page, and 124 requests. A
sheet is often on another site than the page (4 of 10 measured sheets are). The scan
sends such a request to at most 4 other origins, follows a redirect only to an origin
that the page names, and applies the address policy to each request. The output lists
each host that got a request (`dom.hosts`) and the request count (`dom.requests`). Use
`--no-style-sheets` to fetch the home page only.

jsdom reads the page in a child process with a heap of 1,536 MB. The largest of the 56
measured pages needs 448 MB. When a page needs more, or when the `--deadline` ends first,
the child process ends and the command prints the audit result. The `dom` result then has
an `error` and `dom.stopped` is `memory` or `deadline`. The exit code is then 22, also
when the `--fail-on` gate fails. A `--max-old-space-size` value, on the command line of Node or in
`NODE_OPTIONS`, does not change the limit of the child process.

**Scanning many pages of one site?** Almost all of that is about the _origin_, not the
page. Fetch it once and reuse it:

```js
import { scanOrigin, scanPage } from 'honeyguide/readiness';

const origin = await scanOrigin('https://store.example'); // the ~45 requests, once
for (const url of pages) {
  const report = await scanPage(url, origin); // one request per page
}
```

`checkReadiness(site)` is exactly `scanOrigin` followed by `scanPage` on the homepage.
A page report carries `page` alongside `site`, its page-level checks (metadata, headings,
landmarks, images, structured data, server-rendered text) read that page, and its
origin-level checks are the origin scan's. Keep an origin scan for as long as you would
trust a cached robots.txt.

Nothing is POSTed unless you pass `--probe`, which opens one MCP session (`initialize`,
`tools/list`, and `resources/list`). Grading the error contract means calling a
nonexistent tool, so that is a second opt-in: `--probe-error-contract`. Under `--probe`,
MCP endpoints that your site's own documents point at on _other_ origins are not
contacted unless you name their hosts.

A scan is bounded: a 60-second deadline, a 250-request budget and a 32 MB total response
budget, all configurable, plus per-response size caps and a per-origin circuit breaker.
A check that could not run is reported as `na` with `unmeasured: true` and an evidence
string saying why, never as a `fail`, because a spent deadline is a fact about the scan
and not a finding about the site. Its weight still counts in the denominator, so the
score of a partial scan is a lower bound: it can never read higher than a complete scan
of the same site. A scan that measured less than two thirds of the applicable weight is
refused rather than scored.

Results reflect live network behavior. There's a retry, but a flaky CDN can still move a
borderline check between runs. That's why the CI gate defaults to the `not-ready` tier
instead of an exact score.

Run it against sites you operate or have permission to test. What the scanner refuses to
do, and what it cannot protect you from, is in [SECURITY.md](./SECURITY.md).

## The DOM rules

The readiness audit reads raw server HTML. The DOM rules run against a real document
(browser, jsdom, Playwright) and report the offending nodes:

```js
import { scanDom } from 'honeyguide';

const results = scanDom(document); // synchronous, no network
for (const v of results.violations) {
  console.log(v.honeyguide.agentImpact, v.id, v.nodes[0].target, '→', v.honeyguide.remediation);
}
```

| Rule                                     | Agent impact    | What it catches                                                             |
| ---------------------------------------- | --------------- | --------------------------------------------------------------------------- |
| `honeyguide-nonsemantic-control`         | 🛑 blocker      | `<div onclick>` acting as a button, invisible as an action in the a11y tree |
| `honeyguide-ambiguous-control-name`      | 🟠 serious      | "click here" / bare arrows: a name exists but says nothing                  |
| `honeyguide-disclosure-missing-expanded` | 🟡 needs review | popup/menu triggers with no `aria-expanded`                                 |
| `honeyguide-input-missing-autocomplete`  | 🟠 serious      | checkout/identity fields agents can't fill (no `autocomplete` token)        |
| `honeyguide-canvas-no-fallback`          | 🟡 needs review | meaningful `<canvas>` with no DOM/ARIA fallback                             |
| `honeyguide-pointer-only-interaction`    | 🟡 needs review | actions reachable only by hover or drag                                     |
| `honeyguide-agent-blocking-captcha`      | 🟠 serious      | a CAPTCHA/bot-challenge widget on the task path                             |
| `honeyguide-client-rendered-shell`       | 🟠 needs review | empty SPA shell, invisible to non-JS agents                                 |

### Running the rules in a real browser

The rules ship as a self-contained browser build, so driving them in a live page
is two lines rather than a per-rule integration:

```js
await page.addScriptTag({ path: require.resolve('honeyguide/browser-bundle') });
const results = await page.evaluate(() => window.Honeyguide.scanSerializable(document));
```

`scanSerializable` returns only values that survive the `page.evaluate`
boundary. The bundle is self-contained (it carries `dom-accessibility-api` and nothing
else), never reaches for Node, and never includes the readiness audit, so nothing it loads can make a network request
from inside someone's page. Working example: [examples/scan-url.js](./examples/scan-url.js).

Full generated reference: [docs/rules/](./docs/rules/README.md). The rules don't duplicate
WCAG tooling; they cover the agent-specific failure modes existing accessibility tools
don't, and findings carry an `agentImpact` severity (blocker / serious / moderate /
advisory) on that axis. Already running axe-core? A one-line adapter (`honeyguide/axe`)
registers the rules on your existing setup. axe-core is an optional peer dependency and is
never bundled.

## Validated against real agents

Every DOM rule had to survive a corpus of real browser-agent runs on 100+ live e-commerce
sites (324 captured DOM snapshots across full purchase journeys). The corpus killed one
rule outright: it fired 1,000+ times per page on stores agents completed fine. It
downgraded two more to needs-review and confirmed the rest. The methodology is in
[docs/validation.md](./docs/validation.md), and it's the bar for new rules: bring evidence
of real agent behavior.

For how the audit relates to Lighthouse's new Agentic Browsing category and what we
deliberately don't test, see [docs/BENCHMARK.md](./docs/BENCHMARK.md).

## Design choices you might ask about

- **Six runtime dependencies, and a guard against a seventh.** Each is the reference
  implementation of a thing this scanner has to get exactly right -- parse5, robots-parser,
  dom-accessibility-api, content-security-policy-parser, undici, and swagger-parser for
  OpenAPI -- and `scripts/check-package.mjs` fails the build if the list changes.
- **parse5 for HTML**, the reference WHATWG parser that jsdom is built on, rather than
  regexes or a parser of our own. Real markup is malformed in ways only a spec-complete
  parser gets right, and a hand-written one cost more defects than every other module put
  together before it was replaced. The same reasoning picks `robots-parser` for robots.txt,
  `dom-accessibility-api` for accessible names, `content-security-policy-parser` for CSP,
  undici for the transport, and `@apidevtools/swagger-parser` for OpenAPI.
- **One outbound path.** Every request the readiness audit makes goes through a client
  that validates the destination on every redirect hop, streams bodies against a byte cap,
  and draws on a shared deadline and budget. A scanner that follows the target's redirects
  blindly is a request-forgery primitive.
- **Passive by default.** A tool strangers run from CI shouldn't POST to production
  endpoints unasked. Active probes sit behind `--probe` and are documented above.
- **Typed at the edges as well as inside.** TypeScript checks what compiles; it cannot
  check what a JavaScript caller passes or what a server returns. Public entry points
  validate their arguments and throw errors with stable codes, and remote data is narrowed
  rather than trusted. An unknown option is an error, not a silent no-op.

How the pieces fit together: [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

## Limitations

The DOM rules are static analysis. They can't see `addEventListener` handlers, CSS
`:hover` behavior, or runtime JS, which is exactly why several report needs-review
instead of violation. `honeyguide --dom` reads the homepage HTML and its external style
sheets with jsdom 31 or later, as a 1024 by 768 screen with scripts off. On 56 real pages
it gives the findings that Chrome gives for the same bytes, except for 1 finding on 1
page. It follows an `@import` rule in a sheet of the page, and not in an imported sheet.
A sheet that the scan could not read stays in `dom.unreadStyleSheets`: a control that
such a sheet hides is still reported, and a pointer cursor from such a sheet is not seen.
A sheet that a script loads is not read. For the page as a user gets it, load
`honeyguide/browser-bundle` in a browser. The readiness audit is fetch-based: JSON-LD
injected by JavaScript is invisible to it, and applicability detection (API surface, commerce) is heuristic; the
evidence strings say what was and wasn't detected so you can audit the call. Honeyguide
finds necessary conditions for agent operability, not sufficient ones. The definitive
test is still driving a real agent through your funnel.

## Contributing

Rule proposals, false-positive reports (file with a URL, we reproduce every one), and new
readiness checks are all welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md); adding a check
or rule is a single, well-scoped PR. Start with
[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the layout and the reasoning behind it.
Roadmap: [ROADMAP.md](./ROADMAP.md).

```bash
npm ci
npm run check   # typecheck, lint, format, tests
```

## License

MIT, see [LICENSE](./LICENSE). Built by
[AccessibilityChecker.org](https://www.accessibilitychecker.org), with heavy AI assistance
and human review; every rule is validated against the real-agent corpus before it ships.
axe-core is an optional peer dependency used only by the `honeyguide/axe` adapter. It is
not bundled, forked, or modified.
