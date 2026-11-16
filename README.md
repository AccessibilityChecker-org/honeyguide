# Honeyguide

**Can an AI agent find, read, and use your website?**

```bash
npx honeyguide yoursite.com
```

[![CI](https://github.com/AccessibilityChecker-org/honeyguide/actions/workflows/ci.yml/badge.svg)](https://github.com/AccessibilityChecker-org/honeyguide/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/honeyguide)](https://www.npmjs.com/package/honeyguide) [![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

After a few seconds you get a report with a score. This is a real scan of github.com:

![honeyguide CLI report for github.com: 80.4/100, Operable with friction, 37 checks over 5 pages. Core 70.5/75, extended 7.9/25, emerging +2. Passing checks for AI-agent reachability, real 404 answers and llms.txt quality. Failing JSON-LD structured data and OpenAPI specification.](./docs/assets/cli-github.svg)

Each check gives its evidence (what the scanner saw) and a correction that you can copy
into a ticket.

Honeyguide needs Node 24 or later. CI tests it on Node 24 and Node 26. The browser bundle
(`dist/browser/honeyguide.js`) does not need Node.

---

## Why

AI agents are a new audience for websites. Browser agents (ChatGPT agent, Comet from
Perplexity, Claude) read the accessibility tree, the same layer that screen readers use.
A site thus fails for agents where it fails for blind users. It also fails in places
that no tool tested before:

- A WAF blocks the user agents of AI agents, and robots.txt allows them.
- An app shell renders nothing without JavaScript.
- An agent cannot load the cart.

A honeyguide is a bird (_Indicator indicator_) that leads people to wild beehives. Good
markup and agent infrastructure do the same for an agent: they lead it from the homepage
to the checkout.

Honeyguide is an MIT-licensed engine in TypeScript. It uses the reference parsers for the
formats that it reads (see _Design choices_). The build generates the types from the
source. It has two layers:

1. **Readiness audit** (`npx honeyguide`): 37 checks of the site, on up to 5 pages. Can
   an agent find, fetch and read the site? Does the site implement the agent protocols
   that it declares?
2. **DOM rules** (`import { scanDom }`): 8 rules that run on a real document and name the
   control that stops an agent. An adapter for axe-core is optional.

## The readiness audit

```bash
npx honeyguide yoursite.com                       # text report
npx honeyguide yoursite.com --json                # JSON report
npx honeyguide yoursite.com --probe               # also grade a live MCP server
npx honeyguide yoursite.com --fail-on=struggling  # exit 1 when struggling or worse
npx honeyguide yoursite.com --deadline=30000      # limit the time of the full scan
npx honeyguide --help                             # every flag
```

The CI gate compares the tier that the report shows, and the readable floor below is
part of that tier. `--fail-on=struggling` thus never fails a report that shows
`operable`. Give a number in place of a tier name for a score threshold.

Each outcome has its own exit code, so a CI job can tell a low score from a site that the
scanner could not read:

| Code | Meaning                                                                                                               |
| ---- | --------------------------------------------------------------------------------------------------------------------- |
| 0    | The scan finished and the `--fail-on` gate passed.                                                                    |
| 1    | The `--fail-on` gate failed. Reserved also for a planned `--baseline` comparison.                                     |
| 2    | A wrong argument, or a target that Honeyguide does not scan (a private address).                                      |
| 20   | The site gave no answer: DNS, connection, timeout, or HTTP 429 on the homepage.                                       |
| 21   | The site blocked the scanner: HTTP 401 or 403, a bot challenge, or a consent or login page on another site. No score. |
| 22   | The scan did not finish: the deadline, a budget, or an internal error.                                                |
| 130  | The user stopped the scan with Ctrl-C (SIGINT).                                                                       |

Codes 20 to 22 and 130 print the reason and the error code on stderr, and print no
report. The one exception is a `--dom` phase that a limit stops: the command then prints
the report with `dom.stopped`, and the exit code is 22. 130 is 128 plus the signal
number, the code that a shell gives for a command that SIGINT stops.

With `--json`, stdout holds one JSON document and nothing else, whatever the exit code.
Codes 0 and 1 give the report, and so does code 22 after a `--dom` phase that a limit
stopped. Each other code gives an error document, and stderr keeps the text for a person:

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

**Scoring.** The score is from 0 to 100 and has three parts:

- Core (75 points): what each public site needs, so that agents can reach it and read
  it.
- Extended (25 points): surfaces that are specific to agents, such as llms.txt,
  structured data, OpenAPI and commerce protocols. A check that does not apply to your
  site is `n/a` and does not lower the score.
- Emerging (up to +5): credit for standards that are too new to require.

The score gives a tier: `agent-ready`, `operable`, `struggling` or `not-ready`. One rule
changes the tier, the readable floor. A site that an agent can reach and that the server
renders is never below `operable`, also when it has little metadata and no protocol
surfaces. A tier describes what agents can do, and an agent can use a site that it can
read. Hacker News is an example.

Each check reports an `impact` (`high`, `medium` or `low`), the audiences that it
applies to, and the standards that it measures against. A check that fails or partly
passes also has a `problem` sentence, and `guidance` with correction steps in order and
examples that you can copy. [docs/readiness.md](./docs/readiness.md) gives the weights,
the thresholds and the meaning of the severity levels. The maintainers chose the weights,
as each tool of this kind does. Honeyguide publishes them. If you do not agree with a
weight, open an issue.

Some checks that a crawler does not do:

- **Measured reachability.** The scanner fetches your homepage with the user agents of
  the assistant agents ChatGPT-User, Claude-User and Perplexity-User, and compares each
  answer with a baseline fetch. An allow rule in robots.txt has no effect if the WAF
  answers 403 to the same user agents. The requests do not come from the IP addresses of
  those providers.
- **Sample of interior pages.** This finds a site where the server renders only the
  homepage.
- **Quality of llms.txt, and not only its presence.** The index format, code fences in
  pairs, and links that give content.
- **API contract checks.** The presence of OpenAPI and its quality for function calls
  (operationId, descriptions, typed error responses), OAuth discovery, scopes that a
  machine can read, and JSON error responses.
- **Commerce.** UCP and ACP discovery, and a `/cart` page that the server renders.
- **Quality of a live MCP server** (`--probe` only). The scanner opens a real MCP session
  and grades the contract: tool descriptions, parameter schemas, naming, error handling
  and resources. It also scans the tool definitions for prompt injection.

### What the scanner sends to your site

A default scan sends about 45 GET requests, and one more for each redirect hop.
At most 6 requests are in flight at one time, and the scanner tries a request again one
time after a transient network error. The requests are:

- The homepage, one content-negotiation variant, and three fetches with the user-agent
  strings of real AI agents. Each of those three reads only enough to recognise a
  challenge page. `--no-ua-probes` turns them off.
- robots.txt.
- The sitemap: the first 3 that robots.txt declares, or `/sitemap.xml`. Below an index,
  up to 3 files on 2 levels, and 3 of the listed URLs on the site.
- One path that does not exist, to find a soft 404.
- Up to 4 interior pages.
- The about, contact and privacy pages. The scanner tries these places in order, and
  goes to the next only when the one before gives no page with content: the page that
  the homepage links to; `/about`, `/contact` and `/privacy`; their `-us` and `-policy`
  variants; the same paths under the homepage locale, such as `/en-US/about`. A linked
  page that is also in the interior sample is fetched one time.
- `/pricing` and `/cart`.
- 22 well-known documents (llms.txt, AGENTS.md, OpenAPI, MCP, OAuth, UCP and others).
- Up to 3 API descriptions that the homepage names in a `Link` header with
  `rel="service-desc"` or `rel="describedby"`.

The scanner reads at most 256 KB of a failed response, because no check grades the
content of a 404 page. All requests start at the same time, so a scan of a fast site
takes a few seconds.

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

**Many pages of one site.** Almost all of those requests are about the _origin_, not the
page. Fetch the origin one time and use it again:

```js
import { scanOrigin, scanPage } from 'honeyguide/readiness';

const origin = await scanOrigin('https://store.example'); // the ~45 requests, once
for (const url of pages) {
  const report = await scanPage(url, origin); // one request per page
}
```

`checkReadiness(site)` is `scanOrigin`, then `scanPage` on the homepage, and nothing
more. A page report has `page` next to `site`. Its page-level checks (metadata, headings,
landmarks, images, structured data, text from the server) read that page, and its
origin-level checks come from the origin scan. Keep an origin scan for the time that you
would trust a cached robots.txt.

The scanner sends no POST request unless you pass `--probe`. That flag opens one MCP
session (`initialize`, `tools/list` and `resources/list`). To grade the error contract,
the scanner must call a tool that does not exist, so that needs a second flag:
`--probe-error-contract`. Under `--probe`, the scanner does not contact an MCP endpoint
on _another_ origin that the documents of your site name, unless you name its host.

A scan has limits: a deadline of 60 seconds, a budget of 250 requests and a budget of
32 MB for all responses. You can change each of them. Each response also has a size
limit, and each origin has a circuit breaker.

A check that the scanner could not run is `na` with `unmeasured: true`, and its evidence
string gives the reason. It is never a `fail`, because a deadline that ended is a fact
about the scan and not a finding about the site. Its weight stays in the denominator, so
the score of a partial scan is a lower bound: it is never higher than the score of a
complete scan of the same site. When a scan measured less than two thirds of the
applicable weight, the scanner gives an error and no score.

The results show the behavior of the live network. The scanner tries a request again,
but an unstable CDN can still change a check that is near a threshold between two runs.
For that reason the default of the CI gate is the `not-ready` tier, and not a score.

Run the scanner on sites that you operate or that you have permission to test.
[SECURITY.md](./SECURITY.md) lists what the scanner refuses to do, and the risks that it
does not remove.

## The DOM rules

The readiness audit reads the raw HTML from the server. The DOM rules run on a real
document (in a browser, in jsdom or in Playwright) and report the nodes with a barrier:

```js
import { scanDom } from 'honeyguide';

const results = scanDom(document); // synchronous, no network
for (const v of results.violations) {
  console.log(v.honeyguide.agentImpact, v.id, v.nodes[0].target, v.honeyguide.remediation);
}
```

| Rule                                     | Agent impact | What it finds                                                                       |
| ---------------------------------------- | ------------ | ----------------------------------------------------------------------------------- |
| `honeyguide-nonsemantic-control`         | 🛑 blocker   | `<div onclick>` used as a button, which the accessibility tree does not show        |
| `honeyguide-ambiguous-control-name`      | 🟠 serious   | "click here" or an arrow alone: the control has a name that gives no information    |
| `honeyguide-disclosure-missing-expanded` | 🟡 moderate  | a trigger of a popup or a menu with no `aria-expanded`                              |
| `honeyguide-input-missing-autocomplete`  | 🟠 serious   | a checkout or identity field with no `autocomplete` token, which agents cannot fill |
| `honeyguide-canvas-no-fallback`          | 🟡 moderate  | a `<canvas>` with content and no DOM or ARIA fallback                               |
| `honeyguide-pointer-only-interaction`    | 🟡 moderate  | an action that only hover or drag can reach                                         |
| `honeyguide-agent-blocking-captcha`      | 🟠 serious   | a CAPTCHA or bot-challenge widget on the task path                                  |
| `honeyguide-client-rendered-shell`       | 🟠 serious   | an empty app shell, which agents without JavaScript cannot read                     |

### Running the rules in a real browser

The package contains the rules as one browser script with no imports. To run them in a
live page, you need two lines:

```js
await page.addScriptTag({ path: require.resolve('honeyguide/browser-bundle') });
const results = await page.evaluate(() => window.Honeyguide.scanSerializable(document));
```

`scanSerializable` returns only values that `page.evaluate` can return. The bundle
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

The maintainers tested each DOM rule on a corpus of real browser-agent runs on more than
100 live e-commerce sites (324 DOM snapshots of full purchase tasks). After that test,
the maintainers removed one rule, which reported more than 1,000 findings on a page of
stores where the agent completed the task. They changed two more rules to needs-review
and kept the others.
[docs/validation.md](./docs/validation.md) gives the method. A new rule must pass the
same test: evidence of the behavior of a real agent.

[docs/BENCHMARK.md](./docs/BENCHMARK.md) compares the audit with the Agentic Browsing
category of Lighthouse, and lists what Honeyguide does not test.

## Design choices

- **Six runtime dependencies, and a check that refuses a seventh.** Each one is the
  reference implementation of a format that the scanner must read correctly: parse5,
  robots-parser, dom-accessibility-api, content-security-policy-parser, undici, and
  swagger-parser for OpenAPI. `scripts/check-package.mjs` fails the build if the list
  changes.
- **parse5 for HTML.** parse5 is the reference WHATWG parser, and jsdom uses it. Real
  markup has faults that only a parser of the full standard reads correctly. An earlier
  parser of our own caused more defects than all other modules together. For the same
  reason the scanner uses `robots-parser` for robots.txt, `dom-accessibility-api` for
  accessible names, `content-security-policy-parser` for CSP, undici for the transport,
  and `@apidevtools/swagger-parser` for OpenAPI.
- **One outbound path.** Each request of the readiness audit goes through one client.
  The client validates the destination on each redirect hop, stops a body at a byte
  limit, and uses a shared deadline and budget. A scanner that follows each redirect of
  the target lets the target send requests to an internal address.
- **Passive by default.** A tool that people run from CI must not send POST requests to
  production endpoints unless the user asks for it. Active probes need `--probe`, and
  the section above describes them.
- **Types at the boundaries too.** TypeScript checks the code that it compiles. It
  cannot check the value that a JavaScript caller passes, or the data that a server
  returns. The public entry points validate their arguments and throw errors with stable
  codes. The code narrows remote data and does not trust it. An unknown option is an
  error, and the code does not ignore it.

[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) shows how the parts connect.

## Limitations

The DOM rules are static analysis. They cannot see `addEventListener` handlers, CSS
`:hover` behavior, or JavaScript at runtime. For that reason some rules report
needs-review and not a violation. `honeyguide --dom` reads the homepage HTML and its
external style sheets with jsdom 31 or later, as a 1024 by 768 screen with scripts off.
On 56 real pages it gives the findings that Chrome gives for the same bytes, except for 1
finding on 1 page. It follows an `@import` rule in a sheet of the page, and not in an
imported sheet.

A sheet that the scan could not read stays in `dom.unreadStyleSheets`: a control that
such a sheet hides is still reported, and a pointer cursor from such a sheet is not seen.
A sheet that a script loads is not read. For the page as a user gets it, load
`honeyguide/browser-bundle` in a browser.

The readiness audit only fetches. It does not see JSON-LD that JavaScript adds. It uses
heuristics to decide if a site has an API surface or a commerce surface, and the evidence
strings say what the scanner detected and what it did not detect. Honeyguide finds
conditions that are necessary for an agent to operate a site. They are not sufficient.
The final test is a real agent that does the tasks of your site.

## Contributing

Rule proposals, reports of a false positive and new readiness checks are welcome. Give a
URL with a false positive report; the maintainers reproduce each one. See
[CONTRIBUTING.md](./CONTRIBUTING.md): a new check or rule is one small PR. Start with
[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the layout and the reasons for it.
The roadmap is in [ROADMAP.md](./ROADMAP.md).

```bash
npm ci
npm run check   # typecheck, lint, format check, unused code, tests
```

## License

MIT, see [LICENSE](./LICENSE). Built by
[AccessibilityChecker.org](https://www.accessibilitychecker.org), with heavy AI assistance
and human review; every rule is validated against the real-agent corpus before it ships.
axe-core is an optional peer dependency used only by the `honeyguide/axe` adapter. It is
not bundled, forked, or modified.
