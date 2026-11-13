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

- `finalUrl` in the report: the URL that answered after the homepage redirects. The CLI
  prints it under the site when it is not the URL that the user gave. A redirect to
  another path or domain can depend on the location of the scanner, so the report then
  carries a warning that says so. Compare `finalUrl` when two scans of one site differ.

### Changed

- The `sitemap` check reads the sitemap. It requests the `Sitemap:` URLs in robots.txt,
  then `/sitemap.xml` only when none of them is readable. Of the declared sitemaps, it
  grades the first that lists a URL of the site. It follows two levels of a sitemap
  index on the same site, because large sites list an index in an index. It requests 3
  of the listed URLs on the same site. An HTML page at `/sitemap.xml` fails the check. A
  sitemap with dead URLs or no URLs is partial. A scan reads at most 3 declared
  sitemaps, 3 files below an index and 512 KiB per sitemap. The check reports a gzip
  `.xml.gz` file as found but not read. A default scan makes about 45 requests.
- The scan reads robots.txt, the sitemap and the soft-404 probe on the host where the
  homepage lands, because a crawler reads the files of that host. A site whose apex
  redirects to `www` is now graded on the `www` files. When that host is not the host in
  the URL, the evidence of `ai-crawler-access`, `sitemap` and `agent-friendly-404` names it.
- The scan sends every other request to that host too: the well-known documents
  (`llms.txt`, `/.well-known/*`, OpenAPI), `/about`, `/contact`, `/privacy`, `/pricing`,
  `/cart` and the API error probe. The Markdown variant and `--dom` request the final
  URL. A relative link on the homepage resolves against the final URL. `llms-quality`
  follows the links of `llms.txt` on that host. A site that redirects costs fewer
  requests, because these requests skip the redirect. The three AI user-agent probes
  still start at the URL that the user gave.
- A homepage that redirects to a consent or login page on another site gives no report.
  The scan stops with `TARGET_UNREACHABLE` and exit code 2 when the final URL carries a
  URL of the site as the place to return to. Before, the scan graded the files of the
  consent host and gave a score.
- After a redirect to another site, `trust-pages` asks the host in the URL for `/about`,
  `/contact` or `/privacy` when the final host does not answer that page. A page counts
  when it stays on that host and is not the page that the host gives for a missing path.
  This costs at most 7 requests.
- With `--probe`, the MCP probe follows a homepage redirect to `www.` or to HTTPS on the
  same host. After a redirect to another site, the probe stays on the host that the user
  gave and the report says so. Name the other host in `probeEndpointHosts`, or pass
  `--probe-cross-origin`, to probe it.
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
