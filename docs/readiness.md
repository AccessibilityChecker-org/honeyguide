# Honeyguide Readiness: the scored site-level audit

The DOM engine asks _can an agent operate this page?_ Readiness asks _can an agent find,
read, and speak to this site?_, and answers with a **0–100 score and a named tier**.

```bash
npx honeyguide store.example            # pretty report
npx honeyguide store.example --json     # machine-readable
```

```js
import { checkReadiness } from 'honeyguide/readiness';
const r = await checkReadiness('https://store.example');
// r.score, r.tier, r.label, r.buckets, r.checks[], r.profiles
// r.site is the origin you gave; r.finalUrl is the URL that answered after redirects
```

It is a separate export because, unlike the pure-DOM core, it makes **network
requests**: about 45 polite GETs per scan plus one per redirect hop, capped at 6 in flight
and retried once on a transient network error (full request list in the README's "What the
scanner sends to your site"). Active probes (a live MCP session) run only with
`{ probe: true }`. The three fetches that use real AI-agent user-agent strings can be
disabled with `{ uaProbes: false }` / `--no-ua-probes`.

Every scan is bounded and every destination is checked before it is contacted. The limits
and the options that change them are below; what the scanner refuses to do is in
[SECURITY.md](../SECURITY.md).

## Many pages of one site

`checkReadiness(site)` is two steps: `scanOrigin(site)`, which makes the forty-odd
requests that are about the site, and `scanPage(url, origin)`, which fetches one page and
reads it against that material. Call the first once per site and the second per page.
Page-level checks (`html-lang`, `document-metadata`, `heading-hierarchy`,
`semantic-landmarks`, `img-alt-coverage`, `link-text-quality`, `json-ld`,
`high-value-schema`, `org-schema-completeness`, `server-rendered-content`,
`meta-robots-indexable`, `redirect-hygiene`, `security-headers`, `https-transport`,
`http-accessibility`) read the page; everything else is the origin's. `probe`, `uaProbes`
and `interiorPageLimit` are origin-scan options and are fixed for every page scanned
against it. A page report has a `page` field and reports `coverage.requestsMade` as the
origin's requests plus its own, so cost is never understated.

## Bounds and options

| Option              | Default | What it bounds                                                     |
| ------------------- | ------- | ------------------------------------------------------------------ |
| `deadlineMs`        | 60000   | Wall clock for the whole scan.                                     |
| `timeoutMs`         | 12000   | One request.                                                       |
| `maxRequests`       | 250     | Outbound requests, redirect hops and retries included.             |
| `maxTotalBytes`     | 32 MB   | Response bytes across the scan.                                    |
| `maxResponseBytes`  | 2 MB    | One response. Well-known JSON and text get less, OpenAPI does not. |
| `maxConcurrent`     | 6       | Requests in flight.                                                |
| `interiorPageLimit` | 4       | Interior pages sampled.                                            |
| `signal`            | none    | An `AbortSignal`. An abort rejects the scan with `AbortedError`.   |
| `allowedHosts`      | none    | Restrict every request to these hosts. Use this when embedding.    |
| `probePage`         | none    | A hook for a caller that already runs a browser.                   |
| `onProgress`        | none    | A function that the scan calls when it starts a step.              |

A check that could not be run reports `status: 'na'` with `unmeasured: true` and an
evidence string explaining why, and the reason is repeated in `report.warnings`. It is
never a `fail`: a spent deadline is a fact about the scan, not a finding about the site.
It does earn nothing, and its weight stays in the denominator, so a partial scan's score
is a **lower bound** on the complete one. Excluding unmeasured checks instead would let a
scan that measured less report a higher score, which is the wrong direction to be wrong
in. Each bucket reports how many checks were `unmeasured` and how many were
`notApplicable`, and a scan that measured less than two thirds of the applicable weight
throws instead of returning a number.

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

A scan takes some seconds. `onProgress` tells the caller which step the scan starts, so
that a page or a terminal can show it:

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

`index` starts at 1. Most of the time of a scan is in the `site` phase: the checks read
what that phase fetched, and all of them together take a moment. `scanOrigin` gives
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

| Class                         | `code`                    | When                                                                                         |
| ----------------------------- | ------------------------- | -------------------------------------------------------------------------------------------- |
| `InvalidArgumentError`        | `INVALID_ARGUMENT`        | An argument or an option has the wrong type or range.                                        |
| `UrlRefusedError`             | `URL_REFUSED`             | The URL policy refused the target. No connection was made.                                   |
| `TargetUnreachableError`      | `TARGET_UNREACHABLE`      | The homepage gave no answer, or too few requests got answers.                                |
| `TargetBlockedError`          | `TARGET_BLOCKED`          | The site answered with a block, a bot challenge, or a consent or login page on another site. |
| `BudgetExceededError`         | `BUDGET_EXCEEDED`         | The request or byte budget left too little to score.                                         |
| `DeadlineExceededError`       | `DEADLINE_EXCEEDED`       | A step of the scan passed the deadline.                                                      |
| `AbortedError`                | `ABORTED`                 | The caller aborted the scan with `signal`.                                                   |
| `UnsupportedEnvironmentError` | `UNSUPPORTED_ENVIRONMENT` | The runtime has no DNS lookup or no pinned transport.                                        |

`UrlRefusedError` also carries `reason`, a stable slug such as `non-public-address` or
`local-hostname`. `TargetUnreachableError` gives the cause in `details.kind`, and
`details.access` is `unreachable`:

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
answers (`scanPage`) throws the same error, and the message names the page. The origin
checks alone pass the two-thirds rule above, so a report would give a score to a page
that the scanner did not read.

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

One score from three parts. All weights and thresholds below are Honeyguide's own
calibration: scoring is editorial in every tool of this kind, so ours is published,
arguable, and versioned. Open an issue against any weight; that's what they're for.

| Part     | Points   | Meaning                                                                                                                                              |
| -------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core     | 75       | What every public site needs for agents to reach and read it. Weights sum to 75 (enforced by a test).                                                |
| Extended | 25       | Agent-specific surfaces. Inapplicable checks are `na` and excluded from the denominator, so they never penalize. Unmeasured checks are not excluded. |
| Emerging | up to +5 | Adoption of standards too new to require. Never required.                                                                                            |

Each check returns `pass` (full weight), `partial` (half), `fail` (0), or `na`
(excluded), always with human-readable `evidence`, and a copy-pastable `remediation` on
`fail` and `partial`.

**Tiers** (instead of letter grades, because they say what actually happens):

| Score  | Tier                                                                 |
| ------ | -------------------------------------------------------------------- |
| 85–100 | `agent-ready`: an agent can find, read, and operate the site today   |
| 65–84  | `operable`: agents get through, with friction that costs conversions |
| 40–64  | `struggling`: agents complete some tasks, fail others                |
| 0–39   | `not-ready`: agents have little or nothing to work with              |

**The readable floor.** Tiers describe agent _behavior_, and an agent can use a site it
can reach and read. So a site that passes `http-accessibility`, `agent-ua-reachability`,
and `redirect-hygiene` and serves real server-rendered text never rates below `operable`,
whatever its score; the report carries a `tierNote` saying so. Plain-HTML sites (Hacker
News is the canonical case) score low on modern surfaces while being perfectly usable by
every agent; the floor keeps the verdict honest.

**The scoring version.** Each report has `scoringVersion`, and `honeyguide/readiness`
exports the same number as `SCORING_VERSION`. `version` is the version of the report
format. `scoringVersion` increases when a weight, a point total, a tier threshold or the
pass condition of a check changes. Compare two scores only when their scoring versions
are equal: `honeyguide --baseline=<report.json>` refuses the comparison otherwise. The
CHANGELOG lists each increase.

## What each check tells you

Every check in the report carries the same shape:

| field         | what it is                                                                                                                                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`      | `pass`, `partial`, `fail`, or `na`. `fail` and `partial` are open work and are worth keeping apart: a partial is a different conversation from a failure. `na` means nothing on this site made the check applicable, and it is excluded from scoring rather than counted against you. |
| `evidence`    | What was actually observed, with the numbers, so you can check the verdict instead of trusting it.                                                                                                                                                                                    |
| `problem`     | One sentence naming what is wrong. Present on `fail` and `partial` only, because it asserts something about your site.                                                                                                                                                                |
| `impact`      | `high`, `medium` or `low`. See below.                                                                                                                                                                                                                                                 |
| `audiences`   | Which audience sub-scores this check feeds. Empty means foundational.                                                                                                                                                                                                                 |
| `standards`   | The published specs the check measures against.                                                                                                                                                                                                                                       |
| `wcag`        | Set on the few checks that restate an accessibility criterion, `null` otherwise.                                                                                                                                                                                                      |
| `remediation` | The one-line fix. Present on `fail` and `partial` only.                                                                                                                                                                                                                               |
| `guidance`    | The long form: `meaning`, ordered `steps`, and `good` / `bad` / `docs` where they help. Present on `fail` and `partial` only.                                                                                                                                                         |

The full guidance catalog is importable without running a scan, for building a
reference table:

```js
import { GUIDANCE } from 'honeyguide/readiness';
```

## Severity: two scales, on purpose

Honeyguide reports severity on two different axes, and they are not
interchangeable.

**Readiness checks use `impact`** — how much this costs you at the site level:

| impact   | meaning                                                                               |
| -------- | ------------------------------------------------------------------------------------- |
| `high`   | Agents are typically blocked or badly degraded. Fix these before anything else.       |
| `medium` | Agents get through, but with friction that costs you answers, traffic or conversions. |
| `low`    | Worth doing. An agent can already use the site without it.                            |

`impact` is **derived** from the check's own `weight` and `bucket`, never judged
separately:

```js
bucket === 'core' ? (weight >= 7 ? 'high' : 'medium') : weight >= 3 ? 'medium' : 'low';
```

That derivation is the point. A severity that is decided independently of the
score can contradict it, and then a report says "low impact" next to the thing
costing the most points. Ordering a work list by `impact` is the same as
ordering it by what will move the score most; sort by `weight` when you want a
finer grain. Only three checks are `high` (reachability twice over, and
server-rendered content), which is honest: those are the ones that actually stop
an agent.

**DOM rules use `agentImpact`** — `blocker`, `serious`, `moderate`, `advisory`.
That is a per-element judgement about a specific control on a page ("this button
cannot be actuated"), not a site-level score contribution, which is why it has
its own vocabulary. A `blocker` there means an agent hits a wall at that
element. The two scales answer different questions and are never summed.

`status` is a third, separate axis: it says whether the check passed, not how
much it matters. A `fail` on a `low` check and a `fail` on a `high` check are the
same status and very different problems.

## Audiences

Each check can feed one or more audience sub-scores, reported per check in
`audiences` and summarised in `profiles`:

| key                       | label           | who it speaks for                                                                                                     |
| ------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------- |
| `ai_search_visibility`    | AI search       | Assistants answering questions about you from what they have read. Being found, read and quoted correctly.            |
| `browser_agent_usability` | Browser agents  | Agents that open your site and work through it like a person. Whether the page holds up when nobody is looking at it. |
| `api_tool_readiness`      | Tool agents     | Agents that call your API instead of driving your website. Whether that route exists and can be found.                |
| `agentic_commerce`        | Shopping agents | Agents that compare, choose and buy for a customer. Whether prices and checkout are machine-readable.                 |

Four checks feed **no** audience and report an empty list: `https-transport`,
`security-headers`, `agents-md` and `trust-pages`. That is deliberate rather
than missing. They are foundational, they count towards the overall score, and
they apply to every audience instead of belonging to one. Render them as "all
agents" rather than as unassigned.

## Core checks (75 pts)

| id                        | w   | What it verifies                                                                                                                                       |
| ------------------------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `http-accessibility`      | 7   | Homepage answers 200 text/html to a generic client; no bot-challenge page.                                                                             |
| `meta-robots-indexable`   | 3   | No noindex in meta robots / X-Robots-Tag for all crawlers, a search crawler or an assistant agent.                                                     |
| `agent-ua-reachability`   | 7   | **Behavioral**: fetches the homepage AS ChatGPT-User, Claude-User and Perplexity-User vs. the baseline: catches WAF blocks robots.txt can't reveal.    |
| `ai-crawler-access`       | 5   | **Declared**: robots.txt lets search crawlers and assistant agents reach `/`; training crawlers are not scored. Specific-group precedence is honoured. |
| `sitemap`                 | 4   | An XML sitemap that robots.txt declares parses, two index levels are read, and 3 listed URLs answer. An HTML page at `/sitemap.xml` fails.             |
| `agent-friendly-404`      | 4   | A nonexistent path returns a real 404: soft 404s (200) fail; recovery links noted in evidence.                                                         |
| `redirect-hygiene`        | 3   | No meta-refresh or near-empty JavaScript-redirect stub pages.                                                                                          |
| `server-rendered-content` | 13  | Raw HTML carries an H1 and ≥500 chars of visible text (SPA shells fail).                                                                               |
| `document-metadata`       | 5   | Six identity signals: title, lang, description, canonical, og:image, og:type.                                                                          |
| `heading-hierarchy`       | 4   | Exactly one H1, no level skips.                                                                                                                        |
| `semantic-landmarks`      | 4   | ≥3 of main/nav/header/footer (or ARIA equivalents).                                                                                                    |
| `link-text-quality`       | 4   | ≤5% of links with generic text ("click here", "read more"…).                                                                                           |
| `img-alt-coverage`        | 4   | ≥90% of `<img>` carry alt.                                                                                                                             |
| `https-transport`         | 4   | HTTPS + HSTS.                                                                                                                                          |
| `security-headers`        | 4   | ≥3 of CSP / X-Content-Type-Options / frame protection / Referrer-Policy.                                                                               |

## Extended checks (25 pts, normalized over applicable)

| id                        | w   | What it verifies                                                                                                                                                           | Applicability                      |
| ------------------------- | --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `llms-txt`                | 3   | `/llms.txt` with ≥100 chars of real content (SPA-shell responses rejected).                                                                                                | always                             |
| `llms-quality`            | 2   | Navigation-index format (heading, markdown links, <30K chars, balanced code fences); up to 3 same-origin links actually resolve.                                           | only if llms.txt present           |
| `agents-md`               | 2   | `/AGENTS.md`.                                                                                                                                                              | always                             |
| `markdown-negotiation`    | 2   | `Accept: text/markdown` honoured, `Vary: Accept`.                                                                                                                          | always                             |
| `json-ld`                 | 3   | Valid JSON-LD incl. Organization/WebSite.                                                                                                                                  | always                             |
| `high-value-schema`       | 2   | Product/Offer/Article/FAQPage/BreadcrumbList/HowTo/…                                                                                                                       | always                             |
| `org-schema-completeness` | 2   | Organization node carries contactPoint, address, sameAs.                                                                                                                   | always                             |
| `trust-pages`             | 2   | /about, /contact, /privacy (homepage link, fixed path or locale path) with ≥500 chars each.                                                                                | always                             |
| `content-freshness`       | 1   | Last-Modified, modified-time meta, `dateModified`, or `<time datetime>`.                                                                                                   | always                             |
| `context-budget`          | 1   | Every measured page's extracted text ≤100K chars (~25K tokens).                                                                                                            | always                             |
| `interior-pages-render`   | 2   | Samples up to 4 same-origin pages linked from the homepage (redirect-aware) and verifies each is server-rendered.                                                          | only if interior links exist       |
| `openapi-spec`            | 3   | OpenAPI, JSON or YAML, at a `Link` rel `service-desc`/`describedby` target, `/openapi.json`, `/.well-known/openapi.json`, `/openapi.yaml`, `/swagger.json` or `/api-docs`. | only if an API surface is detected |
| `openapi-quality`         | 2   | Spec is agent-callable: operationId ≥90%, descriptions ≥80%, documented 4xx/5xx ≥50%.                                                                                      | only if a parseable spec found     |
| `oauth-discovery`         | 2   | RFC 8414 / OIDC / RFC 9728 metadata at well-known paths.                                                                                                                   | only if API surface                |
| `scoped-permissions`      | 2   | Named OAuth scopes in the spec's security schemes or `scopes_supported` in discovery metadata.                                                                             | only if API surface                |
| `json-error-responses`    | 1   | An unknown `/api/…` path returns an HTTP error with a JSON body, not an HTML page.                                                                                         | only if API surface                |
| `mcp-discovery`           | 2   | `/.well-known/mcp.json`, MCP server card, or llms.txt reference.                                                                                                           | always                             |
| `a2a-agent-card`          | 1   | `/.well-known/agent-card.json`.                                                                                                                                            | always                             |
| `agents-json`             | 1   | `/.well-known/agents.json`.                                                                                                                                                | always                             |
| `pricing-discoverable`    | 1   | `/pricing` page or Offer structured data.                                                                                                                                  | only if API or commerce surface    |
| `cart-reachable`          | 2   | `/cart` answers 200 with server-rendered content.                                                                                                                          | only if commerce surface           |
| `commerce-protocol`       | 2   | UCP (`/.well-known/ucp`) or ACP (`/.well-known/acp.json`).                                                                                                                 | only if commerce surface           |

## Emerging signals (+1 each, capped at +5)

`llms-full-txt` · `web-bot-auth` (RFC 9421) · `oauth-protected-resource` (RFC 9728) ·
`content-signals` · `api-catalog` (RFC 9727) · `agent-skills` · `webmcp` · `ucp` beyond detected surfaces · `explicit-ai-policy` ·
`x402-payments` / MPP · `ap2-payments` · `mcp-quality` (probe mode only).

The registry lives in [src/readiness/emerging.ts](../src/readiness/emerging.ts): adding
a signal is one entry.

### WebMCP

`webmcp` reports how a site exposes [WebMCP](https://github.com/webmachinelearning/webmcp)
tools, and says which route it found: declarative `toolname` form annotations (with a
count), an in-page registration call, or a `/.well-known/webmcp.json` manifest. Sites that
only write about WebMCP are not counted: the API name in prose, meta keywords, comments,
or code samples is a mention, not an implementation.

Tools registered by JavaScript at runtime are invisible to a fetch-based scan, and the
evidence string says so rather than implying the list is complete. A caller that already
runs a browser can close that gap by passing `probePage`, and the disclaimer disappears
because the scan actually looked:

```js
const report = await checkReadiness(url, {
  probePage: async (u) => ({ tools: await myBrowser.listWebMcpTools(u) }),
});
```

See [examples/webmcp-probe.js](../examples/webmcp-probe.js) for a Playwright version.
Honeyguide never launches a browser itself.

A storefront platform's own declaration counts too. Shopify writes
`window.Shopify.MCP = { enabled, mcpEndpoint, tools }` on every storefront and loads an
adapter that registers those tools at runtime; the registration is invisible to a
fetch-based scan, the declaration is not, and the signal names the declared tools. The
declared endpoint is also fed to `mcp-discovery` (partial: declared in page script, not at a
discovery path) and to `--probe`.

## Probe mode: live MCP server quality (`--probe`)

Passive scans never POST. With `--probe`, Honeyguide discovers the MCP endpoint
(well-known documents, llms.txt references, `/api/mcp`, `/mcp`, and the `mcp.<domain>`
convention), opens a real Streamable-HTTP session, and grades the contract an agent would
receive:

| id                      | What it verifies                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| `mcp-transport`         | Streamable HTTP (modern) vs legacy SSE.                                                                  |
| `mcp-tool-listing`      | `tools/list` exposes ≥3 tools.                                                                           |
| `mcp-tool-descriptions` | Every tool described (≥20 chars): agents pick tools by description.                                      |
| `mcp-param-schemas`     | Typed `inputSchema` properties + `required` arrays.                                                      |
| `mcp-tool-naming`       | One naming convention; descriptive, non-generic names.                                                   |
| `mcp-tool-security`     | No prompt-injection patterns in tool definitions (they are injected into every calling agent's context). |
| `mcp-error-handling`    | Unknown tool call → structured JSON-RPC error, not a crash.                                              |
| `mcp-resources`         | If the resources capability is advertised, `resources/list` returns ≥1 (`na` for tool-only servers).     |

All probe requests are read-only by protocol convention. An OAuth 401 challenge is
reported as a _positive_ ("properly protected"). Results live in the report's `mcp` block
and do **not** move the 0–100 score: except that a server passing most of the suite
earns the single `mcp-quality` emerging signal.

## Audience profiles

Every report carries `profiles`: per-audience sub-scores computed from the same check
results (no extra fetches): `ai_search_visibility`, `browser_agent_usability`,
`api_tool_readiness`, `agentic_commerce`. A profile whose checks are all `na` reports
`null`. The CLI prints them as "Readiness by audience".

## Honest limitations

- Fetch-only: JSON-LD injected by JavaScript is invisible (deliberate: the raw HTML _is_
  what budget-constrained agents see; rendered-DOM analysis belongs to the DOM rules).
- Signal extraction uses regexes on raw HTML, not a parser: the failure mode of exotic
  markup is a softer signal, never a crash, and evidence strings say what was measured.
- Applicability detection (API surface, commerce) is heuristic; `na` evidence strings say
  what was and wasn't detected so you can audit the decision.
- Results reflect live network behavior; a flaky CDN can move a borderline check between
  runs even with the retry. Gate CI on the `not-ready` tier or a threshold with headroom.
- A score is not a proof: the definitive test is still driving a real agent through your
  funnel. Honeyguide's [validation loop](./validation.md) exists for exactly that reason.
