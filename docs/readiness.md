# Honeyguide Readiness: the scored audit of a site

The DOM rules answer one question: can an agent operate this page? The readiness audit
answers another: can an agent find, read and talk to this site? The answer is a score
from 0 to 100 and a named tier.

```bash
npx honeyguide store.example            # text report
npx honeyguide store.example --json     # JSON report
```

```js
import { checkReadiness } from 'honeyguide/readiness';
const report = await checkReadiness('https://store.example');
// report.score, report.tier, report.label, report.buckets, report.checks[], report.profiles
// report.site is the origin you gave; report.finalUrl is the URL that answered after redirects
```

The audit is a separate export because it sends network requests. The DOM rules send
none. One scan sends about 47 GET requests, and one more for each redirect hop.
At most 6 requests are in flight at one time. The scanner tries a request again one time
after a network error, a timeout, or HTTP 502, 503 or 504. After HTTP 429, it tries again
one time when the wait is 5 seconds or less. [requests.md](./requests.md) lists the requests.

Active probes (a live MCP session) run only with `{ probe: true }`. Five requests use
the user-agent strings of real AI agents. The requests do not come from the IP addresses of those providers. `{ uaProbes: false }` or `--no-ua-probes` turns
them off.

Each scan has limits, and the scanner checks each destination before it connects. The
limits and their options are below. [SECURITY.md](../SECURITY.md) lists what the scanner
refuses to do.

## Many pages of one site

`checkReadiness(site)` does two steps. `scanOrigin(site)` sends the requests that are
about the site, about 47. `scanPage(url, origin)` fetches one page and reads it
with the data of the origin scan. Call `scanOrigin` one time for a site, and `scanPage`
for each page.

These checks read the page: `document-metadata`, `heading-hierarchy`,
`semantic-landmarks`, `img-alt-coverage`, `link-text-quality`, `json-ld`,
`high-value-schema`, `org-schema-completeness`, `server-rendered-content`,
`meta-robots-indexable`, `redirect-hygiene`, `security-headers`, `https-transport`,
`http-accessibility`, `content-freshness`, `context-budget` and `pricing-discoverable`.
`mcp-discovery` also reads the inline scripts of the page, and `agent-ua-reachability`
gives `na` when the page did not load. All other checks read the origin scan. The page also decides if the API checks and the
commerce checks apply.

`probe`, `uaProbes` and `interiorPageLimit` are options of the origin scan. They apply to
each page that you scan with that origin scan. A page report has a `page` field. Its
`coverage.requestsMade` is the request count of the origin scan plus the requests for the
page, so the report does not give a count that is too low.

## Limits and options

| Option              | Default | What it limits                                                               |
| ------------------- | ------- | ---------------------------------------------------------------------------- |
| `deadlineMs`        | 60000   | The time for the full scan.                                                  |
| `timeoutMs`         | 12000   | One request.                                                                 |
| `maxRequests`       | 250     | Outbound requests. Redirect hops and second tries count.                     |
| `maxTotalBytes`     | 32 MiB  | Response bytes for the full scan.                                            |
| `maxResponseBytes`  | 2 MiB   | One response. Well-known JSON and text get less. OpenAPI gets the full size. |
| `maxConcurrent`     | 6       | Requests in flight.                                                          |
| `interiorPageLimit` | 4       | Interior pages in the sample.                                                |
| `signal`            | none    | An `AbortSignal`. An abort rejects the scan with `AbortedError`.             |
| `allowedHosts`      | none    | The scan sends requests to these hosts only. Use it in a service.            |
| `probePage`         | none    | A hook for a caller that has a browser.                                      |
| `onProgress`        | none    | A function that the scan calls when it starts a step.                        |

A check that the scanner could not run has `status: 'na'` and `unmeasured: true`. Its
evidence string gives the reason, and `report.warnings` repeats the reason. Such a check
is never a `fail`, because a deadline that ended is a fact about the scan, not a finding
about the site.

An unmeasured check gets no points, and its weight stays in the denominator. The score
of a partial scan is thus a **lower bound** of the score of a complete scan. If the
scanner removed unmeasured checks from the denominator, a scan that measured less could
give a higher score.

Each bucket reports the number of `unmeasured` checks and the number of `notApplicable`
checks. When a scan measured less than two thirds of the applicable weight, it throws an
error and gives no score.

## One check

`verifyCheck` runs one check on the homepage, to confirm one fix without the cost of a
full scan:

```js
import { verifyCheck } from 'honeyguide/readiness';
const { check, requestsMade } = await verifyCheck('https://store.example', 'llms-txt');
// check is the entry that checkReadiness gives in report.checks
```

The scan first sends the request for the homepage and turns each other request away. A
check that reads only that page is then measured, and `requestsMade` is 1 plus the
redirect hops. A check that needs another file is unmeasured after that step, so the scan
runs once more with each request of `checkReadiness`. The function takes the options of
`checkReadiness`, except that `probe` does not apply. It throws the errors of
`checkReadiness`, and `InvalidArgumentError` for an id that no check has. The CLI has the
same function as `honeyguide verify <site> <check-id>`.

## Progress

`onProgress` tells the caller which step the scan starts, so that a page or a terminal
can show it:

```js
const report = await checkReadiness('https://store.example', {
  onProgress: (progress) => {
    if (progress.phase === 'check') console.log(progress.index, progress.total, progress.name);
    else console.log(progress.phase);
  },
});
```

| `phase`    | The scan starts                                           | Other fields                   |
| ---------- | --------------------------------------------------------- | ------------------------------ |
| `homepage` | the request for the homepage                              | none                           |
| `site`     | the requests for the other files of the site, in one wave | none                           |
| `probe`    | the MCP session, only with `probe: true`                  | none                           |
| `check`    | one check, in the order of `report.checks`                | `id`, `name`, `index`, `total` |

`index` starts at 1. Most of the time of a scan is in the `site` phase, because the
checks read what that phase fetched. `scanOrigin` gives
`homepage`, `site` and `probe`, and `scanPage` gives the checks. A scan that stops gives
no later step: a blocked homepage gives `homepage` only. The scan does not wait for the
function, and an error that the function throws does not change the report.

The CLI shows the step on one line of stderr when stderr is a terminal, and erases the
line before the report. A pipe or a log file gets no such line.

## Errors

Each error that a scan throws is a `HoneyguideError` with a stable `code`. The package
entry point exports each class, so a caller can use `instanceof`:

```js
import { TargetUnreachableError, UrlRefusedError } from 'honeyguide';
```

| Class                         | `code`                    | When                                                                                                |
| ----------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------- |
| `InvalidArgumentError`        | `INVALID_ARGUMENT`        | An argument or an option has the wrong type or range.                                               |
| `UrlRefusedError`             | `URL_REFUSED`             | The URL policy refused the target. No connection was made.                                          |
| `TargetUnreachableError`      | `TARGET_UNREACHABLE`      | The homepage gave no answer, or too few requests got answers.                                       |
| `TargetBlockedError`          | `TARGET_BLOCKED`          | The site answered with a block, a bot challenge, or a consent or login page on another site.        |
| `BudgetExceededError`         | `BUDGET_EXCEEDED`         | The request or byte budget left too little to score.                                                |
| `DeadlineExceededError`       | `DEADLINE_EXCEEDED`       | The scan does not throw it. At the deadline, the scan gives unmeasured checks or `BUDGET_EXCEEDED`. |
| `AbortedError`                | `ABORTED`                 | The caller aborted the scan with `signal`.                                                          |
| `UnsupportedEnvironmentError` | `UNSUPPORTED_ENVIRONMENT` | The runtime has no DNS lookup or no pinned transport.                                               |

`UrlRefusedError` also carries `reason`, a stable slug such as `non-public-address` or
`local-hostname`. When the homepage gave no answer, `TargetUnreachableError` gives the
cause in `details.kind`, and `details.access` is `unreachable`:

| `details.kind` | Cause                                                     |
| -------------- | --------------------------------------------------------- |
| `dns`          | The host name did not resolve, or resolved to no address. |
| `network`      | The connection failed.                                    |
| `timeout`      | The homepage request reached its timeout.                 |
| `rate-limited` | The homepage answered HTTP 429 without a challenge.       |

The scanner checks the addresses of a host name before it connects. A name that
resolves to a private, loopback, link-local or metadata address is `URL_REFUSED`. A
name with no address is `TARGET_UNREACHABLE`, and the scanner sends no request to it.

When the caller aborts `signal`, the scan rejects with `AbortedError`, whatever it was
doing: a DNS lookup, a request, a wait before a retry, or the last check. It gives no
partial report. A timeout and the deadline keep their own errors.

## When a site blocks the scanner

A block page is not the site, so the scanner does not score it. A report has
`access: "ok"`. An error carries one of the other values: `TargetBlockedError` in
`access`, `TargetUnreachableError` in `details.access`.

| `access`      | Meaning                           |
| ------------- | --------------------------------- |
| `ok`          | The scanner read the page.        |
| `challenged`  | The response was a bot challenge. |
| `forbidden`   | The response was HTTP 401 or 403. |
| `unreachable` | The page gave no response.        |

When the homepage is `challenged` or `forbidden`, the scanner makes no other request
and throws `TargetBlockedError`, with `access`, `status` and `vendor`. The CLI prints
"could not scan" and no score, and exits with code 21. One blocked page of a site that
answers (`scanPage`) throws the same error, and the message names the page. Without this
error, the origin checks alone pass the two-thirds rule, and the report gives a score to a
page that the scanner did not read.

The scanner reads a block from the first response only: the status code, a challenge
header (`cf-mitigated: challenge`, `x-amzn-waf-action`), and the text of a known
challenge page. It knows Cloudflare, AWS WAF, DataDome, HUMAN Security and Akamai,
and `vendor` is `null` for a block that names none of them. A 2xx page with real text is
never a block, whatever cookies or headers the bot protection of the site adds. HTTP 429
with a challenge header or a challenge page is `challenged`. HTTP 429 without one stays
a rate limit (`TargetUnreachableError`).

A homepage request that reaches its timeout throws `TargetUnreachableError` with the
text "the site does not answer automated requests".

## Scoring model

The score has three parts. The maintainers chose each weight and each threshold below.
Honeyguide publishes its choices and gives
them a version. If you do not agree with a weight, open an issue.

| Part     | Points   | Meaning                                                                                                                                                         |
| -------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core     | 75       | What each public site needs, so that agents can reach it and read it. The weights sum to 75, and a test asserts this.                                           |
| Extended | 25       | Surfaces that are specific to agents. A check that does not apply is `na`. The scanner removes it from the denominator. It does not remove an unmeasured check. |
| Emerging | up to +5 | Use of standards that are too new to require. No site needs these points.                                                                                       |

Two checks are in the `emerging` bucket with weight 0: `a2a-agent-card` and `agents-json`.
The scanner has a result for 26 of the 30 recorded sites in `test/fixtures/site-list/`, and
none of the 26 has these documents. The report has the result of each check, and the score
and the audience scores do not count it.

Each check returns `pass` (the full weight), `partial` (half the weight), `fail` (0) or
`na` (not in the score). Each check has an `evidence` string for a person. A `fail` and a
`partial` also have a `remediation` that you can copy into a ticket.

The score gives a tier. A tier describes what agents can do on the site:

| Score              | Tier                                                                          |
| ------------------ | ----------------------------------------------------------------------------- |
| 85 or more         | `agent-ready`: an agent can find, read and operate the site                   |
| 65 to less than 85 | `operable`: agents complete their tasks, with friction that costs conversions |
| 40 to less than 65 | `struggling`: agents complete some tasks and fail others                      |
| less than 40       | `not-ready`: agents have almost nothing that they can use                     |

**The readable floor.** An agent can use a site that it can reach and read. Thus the
tier is never below `operable` when a site passes `http-accessibility`,
`agent-ua-reachability` and `redirect-hygiene`, and serves real text from the server. The
score does not change, and the report has a `tierNote` that says so. A site of plain HTML,
such as Hacker News, gets a low score for the newer surfaces, and an agent that reads HTML
can use it.
The floor makes the tier agree with that fact.

**The scoring version.** Each report has `scoringVersion`, and `honeyguide/readiness`
exports the same number as `SCORING_VERSION`. `version` is the version of the report
format. `scoringVersion` increases when a weight, a point total, a tier threshold or the
pass condition of a check changes. Compare two scores only when their scoring versions
are equal: `honeyguide --baseline=<report.json>` refuses the comparison otherwise. The
CHANGELOG lists each increase.

## What each check tells you

Each check in the report has the same fields:

| Field         | Content                                                                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`      | `pass`, `partial`, `fail` or `na`. A `fail` and a `partial` are both open work, but they are different problems. `na` means that nothing on this site made the check applicable. An `na` check is not in the score. |
| `evidence`    | What the scanner saw, with the numbers, so that you can check the result.                                                                                                                                           |
| `problem`     | One sentence that names the fault. Only a `fail` and a `partial` have it, because it states a fact about your site.                                                                                                 |
| `impact`      | `high`, `medium` or `low`. See below.                                                                                                                                                                               |
| `audiences`   | The audience sub-scores that this check is part of. An empty list means that the check is foundational.                                                                                                             |
| `standards`   | The published specifications that the check measures against.                                                                                                                                                       |
| `wcag`        | A success criterion, on the few checks that repeat an accessibility criterion. `null` on the other checks.                                                                                                          |
| `remediation` | The correction in one line. Only a `fail` and a `partial` have it.                                                                                                                                                  |
| `guidance`    | The long form: `meaning`, `steps` in order, and `good`, `bad` and `docs` where they help. Only a `fail` and a `partial` have it.                                                                                    |

When the correction is a header or a file, [server-config.md](./server-config.md) shows
the config for Nginx, Apache, Caddy, Vercel, Netlify, Cloudflare and Shopify.

You can import the full guidance catalog without a scan, for example to build a reference
table:

```js
import { CHECKS, GUIDANCE } from 'honeyguide/readiness';

for (const check of CHECKS)
  console.log(check.id, check.bucket, check.weight, GUIDANCE[check.id].problem);
```

`CHECKS` gives the metadata of each check: the id, the name, the category, the bucket, the
weight, the audiences and the remediation. `EMERGING_SIGNALS` gives the id of each emerging
signal. The two lists do not contain the code of the checks. To run one check on a site, call `verifyCheck(site, checkId)`.

## Severity: two scales

Honeyguide reports severity on two scales. Do not use one in place of the other.

**Readiness checks use `impact`.** It says how much the check costs you for the full
site:

| `impact` | Meaning                                                                                    |
| -------- | ------------------------------------------------------------------------------------------ |
| `high`   | Agents are usually blocked, or get much less from the site. Correct these checks first.    |
| `medium` | Agents complete their tasks, with friction that costs you answers, traffic or conversions. |
| `low`    | A useful improvement. An agent can use the site without it.                                |

The code calculates `impact` from the `weight` and the `bucket` of the check. Nobody
assigns it by hand:

```js
bucket === 'core' ? (weight >= 7 ? 'high' : 'medium') : weight >= 3 ? 'medium' : 'low';
```

A severity that a person assigns can contradict the score. A report can then show "low
impact" next to the check that costs the most points. With this formula, a list in the
order of `impact` is also in the order of the effect on the score. Sort by `weight` for
more detail. Three checks are `high`: `http-accessibility`, `agent-ua-reachability` and
`server-rendered-content`. A failure of one of them stops an agent.

**DOM rules use `agentImpact`.** Its values are `blocker`, `serious`, `moderate` and
`advisory`. It is a statement about one control on one page, for example "an agent cannot
operate this button". It is not a part of the site score, so it has its own words. A
`blocker` means that an agent cannot continue at that element. Do not add the two scales
together.

`status` is a third, separate value. It says if the check passed, not how important the
check is. A `fail` on a `low` check and a `fail` on a `high` check have the same status,
and they are different problems.

## Audiences

Each check can be part of one or more audience sub-scores. The report gives them for
each check in `audiences`, and gives the sub-scores in `profiles`:

| Key                       | Label           | Audience                                                                                                                          |
| ------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ai_search_visibility`    | AI search       | Assistants that answer questions about you from the text that they read. The checks: can they find, read and quote you correctly? |
| `browser_agent_usability` | Browser agents  | Agents that open your site and use it as a person does. The checks: can an agent use the page without help?                       |
| `api_tool_readiness`      | Tool agents     | Agents that call your API and do not use your website. The checks: does the API exist, and can an agent find it?                  |
| `agentic_commerce`        | Shopping agents | Agents that compare, select and buy for a customer. The checks: can a machine read the prices and the checkout?                   |

Four checks are part of no audience and report an empty list: `https-transport`,
`security-headers`, `agents-md` and `trust-pages`. This is intended. They are
foundational: they count in the full score, and they apply to each audience. Show them as
"all agents", not as "unassigned".

## Core checks (75 points)

| id                        | Weight | What it verifies                                                                                                                                                                                                                       |
| ------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `http-accessibility`      | 7      | The homepage answers 200 with `text/html` to a generic client, and the answer is not a bot-challenge page.                                                                                                                             |
| `meta-robots-indexable`   | 3      | No `noindex` in meta robots or in `X-Robots-Tag`, for all crawlers, for a search crawler or for an assistant agent.                                                                                                                    |
| `agent-ua-reachability`   | 7      | Measured behavior. The scanner fetches the homepage as ChatGPT-User, Claude-User, Perplexity-User, Google-Agent and meta-externalfetcher and compares each answer with the baseline. It finds a WAF block that robots.txt cannot show. |
| `ai-crawler-access`       | 5      | Declared policy. robots.txt lets search crawlers and assistant agents reach `/`. Training crawlers are not in the score. A group for one crawler has precedence.                                                                       |
| `sitemap`                 | 4      | An XML sitemap that robots.txt declares parses, the scanner reads two index levels, and 3 listed URLs answer. An HTML page at `/sitemap.xml` fails.                                                                                    |
| `agent-friendly-404`      | 4      | A path that does not exist returns a real 404. A soft 404 (status 200) fails. The evidence names links that help the agent to continue.                                                                                                |
| `redirect-hygiene`        | 3      | No meta-refresh page, and no page that is almost empty and redirects with JavaScript.                                                                                                                                                  |
| `server-rendered-content` | 13     | The raw HTML has an H1 and 500 or more characters of visible text. The shell of a single-page app fails.                                                                                                                               |
| `document-metadata`       | 5      | 5 or more of six identity signals: title, lang, description, canonical, og:image, og:type. 3 or 4 give `partial`.                                                                                                                      |
| `heading-hierarchy`       | 4      | One H1, and no level that is skipped.                                                                                                                                                                                                  |
| `semantic-landmarks`      | 4      | 3 or more of main, nav, header and footer (or their ARIA roles).                                                                                                                                                                       |
| `link-text-quality`       | 4      | 5% or less of the links have generic text ("click here", "read more").                                                                                                                                                                 |
| `img-alt-coverage`        | 4      | 90% or more of the `<img>` elements have `alt`.                                                                                                                                                                                        |
| `https-transport`         | 4      | HTTPS and HSTS.                                                                                                                                                                                                                        |
| `security-headers`        | 4      | 3 or more of CSP, X-Content-Type-Options, frame protection and Referrer-Policy.                                                                                                                                                        |

## Extended checks (25 points, for the applicable checks)

| id                        | Weight | What it verifies                                                                                                                                                                   | Applies                            |
| ------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `llms-txt`                | 3      | `/llms.txt` with 100 or more characters of real content. The scanner refuses the shell of a single-page app.                                                                       | always                             |
| `llms-quality`            | 2      | The format of a navigation index: a heading, Markdown links, less than 30K characters, code fences in pairs. Up to 3 links on the same origin answer.                              | only if llms.txt is present        |
| `agents-md`               | 2      | `/AGENTS.md`.                                                                                                                                                                      | always                             |
| `markdown-negotiation`    | 2      | The site answers `Accept: text/markdown` with Markdown, and sends `Vary: Accept`.                                                                                                  | always                             |
| `json-ld`                 | 3      | Valid JSON-LD that includes Organization or WebSite.                                                                                                                               | always                             |
| `high-value-schema`       | 2      | A type such as Product, Offer, Article, FAQPage, BreadcrumbList or HowTo.                                                                                                          | always                             |
| `org-schema-completeness` | 2      | The Organization node has contactPoint, address and sameAs.                                                                                                                        | always                             |
| `trust-pages`             | 2      | `/about`, `/contact` and `/privacy` (a link on the homepage, a fixed path or a locale path), each with 200 or more characters.                                                     | always                             |
| `content-freshness`       | 1      | Last-Modified, a modified-time meta tag, `dateModified`, or `<time datetime>`.                                                                                                     | always                             |
| `context-budget`          | 1      | The text of each measured page is 100K characters or less (approximately 25K tokens).                                                                                              | always                             |
| `interior-pages-render`   | 2      | The scanner samples up to 4 pages on the same origin that the homepage links to, follows redirects, and verifies that the server renders each page.                                | only if interior links exist       |
| `openapi-spec`            | 3      | OpenAPI, JSON or YAML, at a `Link` target with rel `service-desc` or `describedby`, `/openapi.json`, `/.well-known/openapi.json`, `/openapi.yaml`, `/swagger.json` or `/api-docs`. | only if an API surface is detected |
| `openapi-quality`         | 2      | An agent can call the API from the spec: operationId on 90% or more, descriptions on 80% or more, documented 4xx or 5xx responses on 50% or more.                                  | only if a spec parses              |
| `oauth-discovery`         | 2      | Metadata of RFC 8414, OIDC or RFC 9728 at the well-known paths.                                                                                                                    | only if an API surface is detected |
| `scoped-permissions`      | 2      | Named OAuth scopes in the security schemes of the spec, or `scopes_supported` in the discovery metadata.                                                                           | only if an API surface is detected |
| `json-error-responses`    | 1      | An unknown `/api/…` path returns an HTTP error with a JSON body, not an HTML page.                                                                                                 | only if an API surface is detected |
| `mcp-discovery`           | 2      | `/.well-known/mcp.json`, an MCP server card, or a reference in llms.txt.                                                                                                           | always                             |
| `pricing-discoverable`    | 1      | A `/pricing` page or Offer structured data.                                                                                                                                        | only if an API or commerce surface |
| `cart-reachable`          | 2      | `/cart` answers 200 with content that the server renders.                                                                                                                          | only if a commerce surface         |
| `commerce-protocol`       | 2      | UCP (`/.well-known/ucp`) or ACP (`/.well-known/acp.json`).                                                                                                                         | only if a commerce surface         |

## Emerging signals (+1 each, +5 maximum)

Each signal that the scanner detects adds 1 point:

| id                         | The scanner detects                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------ |
| `llms-full-txt`            | An `llms-full.txt` text file.                                                        |
| `web-bot-auth`             | A Web Bot Auth key directory (RFC 9421).                                             |
| `oauth-protected-resource` | Protected-resource metadata (RFC 9728).                                              |
| `content-signals`          | `Content-Signal` lines in robots.txt.                                                |
| `ai-preferences`           | AI usage preferences of the IETF AIPREF drafts. See below.                           |
| `api-catalog`              | An API catalog (RFC 9727).                                                           |
| `agent-skills`             | An Agent Skills index.                                                               |
| `webmcp`                   | WebMCP tools. See below.                                                             |
| `ucp`                      | A UCP profile on a site where the scanner found no shop.                             |
| `explicit-ai-policy`       | robots.txt rules that name AI agents.                                                |
| `x402-payments`            | An x402 payment descriptor, or an `x-payment-info` header on the scanned page (MPP). |
| `ap2-payments`             | An agent card that names a payments capability (AP2).                                |
| `mcp-quality`              | An MCP server that passes 4 or more of 5 or more graded checks. Only with `--probe`. |

Two checks are also in the `emerging` bucket, with weight 0. The score does not count
them:

| id               | What it verifies                | Applies |
| ---------------- | ------------------------------- | ------- |
| `a2a-agent-card` | `/.well-known/agent-card.json`. | always  |
| `agents-json`    | `/.well-known/agents.json`.     | always  |

The registry is in [src/readiness/emerging.ts](../src/readiness/emerging.ts). A new
signal is one entry.

### AI usage preferences

`ai-preferences` reports a site that states AI usage preferences in the form of the IETF
AIPREF drafts: a `Content-Usage` response header on the homepage, or a `Content-Usage` rule
in robots.txt
([draft-ietf-aipref-attach-05](https://datatracker.ietf.org/doc/html/draft-ietf-aipref-attach-05)).
The signal needs one preference or more for a category of
[draft-ietf-aipref-vocab-08](https://datatracker.ietf.org/doc/html/draft-ietf-aipref-vocab-08):
`train-ai`, `ai-use` or `search`, with the value `y` or `n`. The evidence lists each
preference. The signal does not grade the preference: `train-ai=n` counts as `train-ai=y`
does. The drafts are not final, so the header, the rule and the categories can change.

### WebMCP

`webmcp` reports how a site gives its [WebMCP](https://github.com/webmachinelearning/webmcp)
tools to agents, and names the method that it found:

- `toolname` attributes on forms, with a count
- a registration call in the page
- a `/.well-known/webmcp.json` manifest

A site that only writes about WebMCP does not count. The API name in text, in meta
keywords, in comments or in code samples is not an implementation.

A scan that only fetches cannot see tools that JavaScript registers at runtime. The
evidence string says so, and does not claim that the list is complete. A caller that has
a browser can pass `probePage`. The scan then reads the tools from the browser, and the
evidence string does not have that note:

```js
const report = await checkReadiness(url, {
  probePage: async (url) => ({ tools: await myBrowser.listWebMcpTools(url) }),
});
```

See [examples/webmcp-probe.js](../examples/webmcp-probe.js) for a Playwright version.
Honeyguide never starts a browser.

A declaration of a storefront platform counts too. Shopify writes
`window.Shopify.MCP = { enabled, mcpEndpoint, tools }` on each storefront, and loads an
adapter that registers those tools at runtime. A scan that only fetches cannot see the
registration, but it can see the declaration, and the signal names the declared tools.
The scanner also gives the declared endpoint to `mcp-discovery` and to `--probe`. For
`mcp-discovery` the result is `partial`, because the declaration is in a page script and
not at a discovery path.

## Probe mode: the quality of a live MCP server (`--probe`)

A passive scan never sends a POST request. With `--probe`, Honeyguide finds the MCP
endpoint, opens a real Streamable HTTP session, and grades the contract that an agent
gets. It looks for the endpoint in the well-known documents, in the references in
llms.txt, at `/api/mcp` and `/mcp`, and at the host `mcp.<domain>`.

| id                      | What it verifies                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `mcp-transport`         | Streamable HTTP (the current transport) or the older SSE transport.                                                      |
| `mcp-tool-listing`      | `tools/list` gives 3 tools or more.                                                                                      |
| `mcp-tool-descriptions` | Each tool has a description of 20 characters or more. Agents select a tool by its description.                           |
| `mcp-param-schemas`     | `inputSchema` properties with types, and `required` arrays.                                                              |
| `mcp-tool-naming`       | One naming convention, and names that describe the tool.                                                                 |
| `mcp-tool-security`     | No prompt-injection patterns in the tool definitions. Each agent that calls the server reads these definitions.          |
| `mcp-error-handling`    | A call to an unknown tool gives a structured JSON-RPC error and does not stop the server.                                |
| `mcp-resources`         | If the server advertises the resources capability, `resources/list` gives 1 or more (`na` for a server with tools only). |

By the convention of the protocol, each probe request only reads. An OAuth 401 challenge
is a good result ("properly protected"). The results are in the `mcp` block of the
report, and they do **not** change the score from 0 to 100. There is one exception: a
server that passes 4 or more of the graded MCP checks, with 5 or more graded, gets the
emerging signal `mcp-quality`.

## Audience profiles

Each report has `profiles`: a sub-score for each audience, calculated from the same check
results with no more requests. The keys are `ai_search_visibility`,
`browser_agent_usability`, `api_tool_readiness` and `agentic_commerce`.
`profiles.<key>.score` is `null` when no check of the profile applies. The CLI prints the profiles as "Readiness by
audience".

## Limitations

- The scanner only fetches. It does not see JSON-LD that JavaScript adds. This is
  intended: the raw HTML is what an agent with a small budget sees. Analysis of the
  rendered DOM is the task of the DOM rules.
- The scanner parses the raw HTML with parse5, the parser that jsdom uses. It reads the
  text bodies (`robots.txt`, `llms.txt`, `AGENTS.md`) with their own parsers or with bounded
  scans. Evidence strings say what was measured.
- The scanner uses heuristics to decide if a site has an API surface or a commerce
  surface. The evidence string of an `na` check says what the scanner detected and what
  it did not detect, so that you can check the decision.
- The results show the behavior of the live network. An unstable CDN can change a check
  that is near a threshold between two runs, also with the second try. Gate CI on the
  `not-ready` tier, or on a threshold with a margin.
- A score is not a proof. The final test is a real agent that does the tasks of your
  site. The [validation loop](./validation.md) of Honeyguide exists for that reason.
