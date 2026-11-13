# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/). Semantic Versioning.

Scoring weights and tier thresholds may be recalibrated in minor versions. The report
carries its own format version, and any calibration change is listed here.

## Unreleased

### Added

- `scanOrigin(site)` and `scanPage(url, origin)` in `honeyguide/readiness`. The origin
  scan makes the requests that are about the site; a page scan makes one. A scanner that
  audits many pages of one site should fetch the origin once and reuse it.
  `checkReadiness` is the two composed and reports exactly what it did before. A page
  report carries a `page` field.

- WebMCP and MCP as a storefront platform declares them. Shopify switches WebMCP on for
  every store with an inline `window.Shopify.MCP` block; the `webmcp` signal now reports
  the declared tools, `mcp-discovery` credits the declared endpoint as partial evidence,
  and `--probe` tries it. Every Shopify store previously read as having neither.

- OpenAPI discovery reads the homepage's `Link` header (RFC 8288). The scanner requests
  up to 3 targets with `rel="service-desc"` or `rel="describedby"`. It also tries
  `/swagger.json` and `/api-docs`. A target on another origin counts, because the site
  declared it. The URL policy and `allowedHosts` still apply to it. A target at a private
  address grades as a missing document, because no public client can read it.

### Changed

- `ai-crawler-access` puts each known bot in one of three groups: search crawlers,
  assistant agents and training crawlers. The check scores access for search crawlers
  and assistant agents only. A robots.txt that blocks only training crawlers gets full
  points. The evidence reports that block as `na` with a note.
  `meta-robots-indexable` uses the same groups: an X-Robots-Tag `noindex` scoped to a
  training crawler such as `GPTBot` does not fail the check.

- `agent-ua-reachability` sends its probes as the assistant agents ChatGPT-User,
  Claude-User and Perplexity-User, not as ClaudeBot, GPTBot and PerplexityBot. A site
  can allow a crawler only from the IP addresses of its provider, so the evidence says
  that the probe does not come from those addresses.

- Breaking: the package has the subpaths `.`, `./readiness`, `./rules`, `./axe`,
  `./browser` and `./browser-bundle`. The subpaths `honeyguide/guidance`,
  `honeyguide/html` and `honeyguide/net` are removed. `honeyguide/readiness` exports
  `GUIDANCE`. The HTML parser and the pinned transport are internal code.
- Breaking: `scan` is now `scanDom` in `honeyguide`, in `honeyguide/browser` and on
  `window.Honeyguide`. The `ScanOptions` type is now `DomScanOptions`. The error messages
  and the `details.path` of the function use the new name.
- Breaking: `normalizeSite` in `honeyguide/readiness` is now `normaliseSite`.
- Breaking: the `Rule` type has no `enabled` field and no `options` field, and `evaluate`
  takes only the node. No rule used them. `toAxePayload()` (`honeyguide/axe`,
  `honeyguide/browser`) sends no `enabled` on a rule and no `options` on a check. The axe
  results are the same, because axe-core uses its defaults. The error for an empty `rules`
  list is now `scanDom(options).rules matched no rule.`
- Fewer and smaller requests per scan, with no check reading anything different:
  interior pages are fetched in the same wave as the well-known documents instead of a
  second one; `/about-us`, `/contact-us` and `/privacy-policy` are fetched only when the
  primary path does not answer; the three AI user-agent probes read 64 KiB, enough to
  recognise a challenge page; a non-2xx response is read to 256 KB at most. Roughly 40
  requests per scan rather than 45 and 10-15% less wall time on the sample sites; the
  large saving is `scanOrigin` + `scanPage` for anyone scanning more than one page.
- The parsers are the reference libraries: parse5, robots-parser, dom-accessibility-api,
  content-security-policy-parser, undici and swagger-parser replace the hand-written
  HTML, robots.txt, accessible-name, CSP and OpenAPI code and the raw-Node transport.
  DNS pinning is the default transport on Node.
- One table holds the required fields of each well-known JSON document. Every check that
  reads a document uses this table. OAuth protected resource metadata counts only with
  `resource`, as RFC 9728 requires. `authorization_servers` or `scopes_supported` alone
  no longer count. `resource` alone no longer counts as authorization server metadata.

### Fixed

- A response body that a connection reset cuts short is now a `network` failure. Before,
  a streamed body gave the partial content as a complete page (or a false `budget`
  failure), and a fetch without a stream gave an empty page with status 200. The client
  retries the failure, and the failure counts toward the circuit breaker of the origin.
- A check with the status `na` (not applicable or not measured) no longer carries
  `remediation` or `guidance`. The report gave fix steps for things the scanner did not
  see.

### Fixed

- A host that does not answer now fails after two request timeouts (the request and its
  retry), not after a 10-second connect timeout for each of its addresses.
  `--timeout=3000` stopped after 24 seconds and now stops after about 7. The message
  gives the number of attempts, for example "request exceeded 3000ms; 2 attempts".

## 1.0.0

First public release. Two layers over one idea: can an AI agent find, read and use this
website?

### The readiness audit

`honeyguide/readiness` and the `honeyguide` command. 37 site-level checks over up to five
pages, scored 0-100 and mapped to a named tier: `agent-ready`, `operable`, `struggling`,
`not-ready`.

- **Scoring.** Core checks (75 points) are what every public site needs for agents to
  reach and read it, and their weights sum to 75, which a test enforces. Extended checks
  (25 points) cover agent-specific surfaces and are normalised over applicable checks
  only, so a check that does not apply is `na` and never penalises. Emerging signals add
  up to +5 for standards too new to require.
- **The readable floor.** A site that is reachable and server-rendered never rates below
  `operable`, whatever its score, and the report says when the floor was applied. Tiers
  describe behaviour, and an agent can use a site it can read.
- **Behavioural reachability.** The homepage is fetched _as_ ClaudeBot, GPTBot and
  PerplexityBot and compared to a baseline, because a robots.txt allow means nothing if
  the WAF returns 403 to the same user agents.
- **Interior-page sampling**, redirect-aware, so a site that server-renders only its front
  door is caught.
- **llms.txt quality**, not just presence: index format, balanced code fences, and whether
  the links resolve to content.
- **API surface checks**: OpenAPI presence and function-calling quality, OAuth and OIDC
  discovery, machine-readable scopes, JSON error contracts. Applied only when an API
  surface is detected.
- **Commerce checks**: UCP and ACP discovery, a server-rendered cart, pricing
  discoverability. Applied only on detected commerce surfaces.
- **Live MCP quality suite** behind `--probe`: opens a real session and grades transport,
  tool listing, descriptions, parameter schemas, naming, error handling and the resources
  contract, plus a prompt-injection scan of the tool definitions. Score-neutral except one
  emerging signal.
- **Audience sub-scores** in every report: AI search, browser agents, tool agents,
  shopping agents.
- **Fix guidance on every finding**: an `impact` level, the standards the check measures
  against, a `problem` sentence, ordered fix steps and copyable good and bad examples. The
  full catalog is importable without running a scan (`honeyguide/guidance`).

### The DOM rules

`import { scan }`. Eight element-level rules that run against a real document and name the
exact node that will strand an agent, each with an `agentImpact` severity (blocker,
serious, moderate, advisory). Synchronous, no network, no dependencies. An optional
one-line adapter registers them on an existing axe-core setup; axe-core is an optional
peer dependency and is never bundled.

Every rule was developed against a corpus of real browser-agent runs on 100+ live
e-commerce sites, documented in [docs/validation.md](./docs/validation.md). The corpus
removed one rule that fired 1,000+ times per page on stores agents completed fine, scoped
`input-missing-autocomplete` to real checkout forms, and downgraded
`disclosure-missing-expanded` to needs-review.

### Safety

The audit is a network client acting on your behalf, so it is bounded and it will not go
where you did not send it. Full detail in [SECURITY.md](./SECURITY.md).

- Every destination is resolved and classified before connecting. Loopback, private,
  link-local, carrier-grade NAT, multicast, reserved, documentation and cloud-metadata
  addresses are refused, across IPv4, IPv6, IPv4-mapped IPv6 and NAT64.
- Redirects are followed manually and revalidated hop by hop, so a public origin cannot
  redirect the scanner into a private network.
- Response bodies are read as a stream against a byte counter and the reader is cancelled
  at the cap. `Content-Length` is a hint and is never trusted.
- A scan has a wall-clock deadline, a byte budget and a request budget, all configurable,
  plus an `AbortSignal` for cancellation and a per-origin circuit breaker.
- Nothing is POSTed unless you pass `--probe`. Under `--probe`, MCP endpoints named by the
  target's own documents are contacted only when same-origin; calling a nonexistent tool
  to grade the error contract is a second opt-in.

### Engineering

- TypeScript with every strict compiler flag enabled. Types are generated from the source,
  so they cannot drift from it.
- Zero runtime dependencies in the published package.
- Server HTML is parsed by a hand-written tolerant tokenizer and document model
  (`honeyguide/html`), not pattern-matched.
- Public entry points validate their arguments and throw typed errors carrying stable
  codes. Unknown options are an error rather than a silent no-op.
- A check that cannot run reports `na` with `unmeasured: true` and an evidence string
  saying why, never a failure: a spent deadline is a fact about the scan, not a finding
  about the site.
- 214 tests, run on Node 18, 20, 22 and 24, including a security suite and a
  hostile-input suite for the parser.

### CLI

`npx honeyguide <domain>` with `--json`, `--dom`, `--probe`, `--probe-cross-origin`,
`--probe-error-contract`, `--no-ua-probes`, `--allow-private-addresses`, `--timeout`,
`--deadline` and `--fail-on=<tier|score>`. The CI gate compares the tier the report
actually shows, so it can never fail a result the tool itself called `operable`.
