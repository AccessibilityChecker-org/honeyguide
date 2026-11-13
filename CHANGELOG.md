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

### Changed

- Breaking: Honeyguide now needs Node 24 or later. Node 18 and 20 are past their end
  of life, and Node 22 gets only maintenance fixes. CI runs the tests on Node 24 and 26.
  On Node 18, 20 or 22, stay on 1.0.0.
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
- Breaking: `honeyguide --dom` needs jsdom 31 or later. With an older jsdom, the `dom`
  result is an error that names the version. jsdom 25 reported 2,048 links on one real
  page that a browser hides.
- The DOM rules read the computed style of jsdom 31 to decide what is hidden. A media
  query, a more specific rule, a cascade layer, a closed `<dialog>`, a `popover` and
  `hidden="until-found"` now give the same result in jsdom as in Chrome. Before, the scan
  reported controls that such a rule hides, and missed controls that a later rule shows.
- `honeyguide --dom` reads the external style sheets of the home page, so a control that
  a sheet hides is not reported and a pointer cursor from a sheet is seen. On 56 real
  pages, 650 findings that Chrome does not give and 277 findings that only Chrome gave
  became 1 and 0. The scan fetches each sheet through its own HTTP client, with the
  address policy and the budgets; jsdom sends no request. It follows an `@import` rule in
  a sheet of the page. Limits: 100 sheets, 4 MiB for one sheet, 8 MiB for one page, 4
  origins other than the page. `--no-style-sheets` turns the requests off.
- `honeyguide --dom` reports `dom.readStyleSheets`, `dom.unreadStyleSheets`,
  `dom.requests` and `dom.hosts`: the sheets that it applied, the sheets that it could
  not read, the requests of the DOM phase, and each host that got one. The text report
  keeps the note "Not measured without a browser" for the unread sheets.
- `honeyguide --dom` runs jsdom in a worker thread with a heap of 1,536 MB, and stops it
  at the `--deadline`. Before, an inline `<style>` of 272 kB made the command use 3 GB or
  stop with an out-of-memory error, and no deadline applied while jsdom ran. The audit
  result now prints in each case. The `dom` result has an `error` and a new field
  `dom.stopped`: `memory` (the page was too large), `deadline` or `cancelled`. The exit
  code stays that of the `--fail-on` gate.
- The pinned transport uses undici 8. Over HTTPS, a scan now also accepts zstd
  compression. The scan stays on HTTP/1.1.
- The OpenAPI checks use swagger-parser 13. A `$ref` to `__proto__` is now a missing
  reference in the `openapi-quality` evidence.
- The HTML parser is parse5 8.1.1, which fixes crashes and slow parses on hostile markup.

### Fixed

- On Node 26, a scan of an `https://` URL with an IP address as the host failed before
  the TLS handshake. The transport now sends no server name for an IP address.
- `HtmlDocument.parse` threw a `RangeError` on two low surrogates in a row. It now reads
  them as text.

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
