# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/). Semantic Versioning.

Scoring weights and tier thresholds may be recalibrated in minor versions. The report has a
format version (`version`), and this file lists each calibration change. Such a
change increases the `scoringVersion` of the report.

## Unreleased

## 1.1.0

### Added

- A GitHub Action: `uses: AccessibilityChecker-org/honeyguide@v1`. One scan writes the
  markdown report to the job summary, sends the findings to code scanning, fails the job
  below a tier or a baseline, and sets the outputs `score` and `tier`. The README and
  `examples/workflows` have workflows to copy.
- `--json-file=<path>` and `--sarif-file=<path>` write the JSON report and the SARIF log
  to files as well as the format on stdout, so one scan gives all three.
- After a text report, the CLI prints a README badge with the score (a static shields.io
  image). The README shows the snippet.

### Changed

- The release workflow publishes only for a full version tag (`v1.1.0`), so the moving
  major tag of the action (`v1`) does not start a release.
- Honeyguide runs on Node 22.22 or later (was 24). CI tests Node 22, 24 and 26.
- docs/comparison.md compares Honeyguide with Cloudflare's isitagentready.com.

### Documentation

- docs/validation.md and the README describe the 108-store corpus accurately: the agent
  was a rule-based script in headless Chromium, and most of the 65 runs that did not
  reach checkout ended because the script did not find a product page. A new section lists
  the limits of the validation.

## 1.0.1

### Fixed

- The `honeyguide` command. In 1.0.0, npm removed the `bin` entry while publishing,
  because it rejected the path `./bin/honeyguide.js`, so the package installed but
  `npx honeyguide` had no command to run. The path is now `bin/honeyguide.js`, and the
  package check fails when `npm publish` would correct `package.json`.

- `examples/webmcp-probe.js` lists tools with `getTools()`, the method in the WebMCP
  spec. It called `listTools()`, which current Chrome does not have, so the probe
  reported no tools on every site. Older builds that have only `listTools()` still work.
  The probe copies `name` and `description` from each entry, so it also works with
  the `Tool` objects that Chrome 160 returns.

## 1.0.0

First public release. Honeyguide has two layers. Both test if an AI agent can find, read
and use a website.

### The readiness audit

`honeyguide/readiness` and the `honeyguide` command. 37 site-level checks over up to five
pages by default, scored from 0 to 100 and mapped to a named tier: `agent-ready`, `operable`,
`struggling`, `not-ready`.

- **Scoring.** Core checks (75 points) are what every public site needs for agents to
  reach and read it, and their weights sum to 75, which a test enforces. Extended checks
  (25 points) cover agent-specific surfaces and are normalised over applicable checks
  only, so a check that does not apply is `na` and never penalises. Emerging signals add
  up to +5 for standards too new to require.
- **The readable floor.** A site never rates below `operable` when it passes
  `http-accessibility`, `agent-ua-reachability` and `redirect-hygiene`, and the server
  renders its text. The report says when the floor applies. Tiers
  describe behaviour, and an agent can use a site it can read.
- **Behavioural reachability.** The scanner fetches the homepage with the user agents of
  five agents that fetch for a person (ChatGPT-User, Claude-User, Perplexity-User,
  Google-Agent and meta-externalfetcher). It compares each answer with a baseline fetch,
  because a robots.txt allow has no effect if the WAF returns 403 to the same user agents.
  The requests do not come from the IP addresses of those providers.
- **Interior-page sampling** that follows redirects, so the scanner finds a site that
  server-renders only its homepage.
- **llms.txt quality**: the index format, code fences in pairs, and links that give
  content.
- **API surface checks**: OpenAPI presence and function-calling quality, OAuth and OIDC
  discovery, machine-readable scopes, JSON error contracts. Applied only when an API
  surface is detected.
- **Commerce checks**: UCP and ACP discovery, a server-rendered cart, pricing
  discoverability. Applied only on detected commerce surfaces. The pricing check also
  applies to a site with an API.
- **Live MCP quality suite** behind `--probe`: opens a real session and grades transport,
  tool listing, descriptions, parameter schemas, naming, error handling and the resources
  contract, plus a prompt-injection scan of the tool definitions. The suite does not change the
  score, except for the emerging signal `mcp-quality`.
- **Audience sub-scores** in every report: AI search, browser agents, tool agents,
  shopping agents.
- **Fix guidance on every finding**: an `impact` level, the standards the check measures
  against, a `problem` sentence and ordered fix steps. Most checks also have a good
  example that you can copy, and some have a bad example. The full catalog is importable
  without running a scan (`GUIDANCE` from `honeyguide/readiness`). `CHECKS` and
  `EMERGING_SIGNALS` give the metadata of each check and signal, without the check code.
- **A closed set of public types**: `honeyguide/readiness` exports only the report types
  and the options. The internal types of the scanner are not part of the API, and
  `OriginScan.state` is an opaque value that only `scanPage` reads.

### The DOM rules

`import { scanDom } from 'honeyguide'`. Eight element-level rules that run against a real
document and name the node that stops an agent, each with an `agentImpact` severity
(blocker, serious, moderate, advisory). `scanDom` is synchronous and sends no request. A rule
that throws does not stop the scan. The results list the rule in `errors`, and its node is in
no result list. A rule that threw on its candidates is not in `inapplicable`, because
`inapplicable` says that a rule found no candidates. `enrich()` reads and validates the
`errors` of its input. The rules use one library, `dom-accessibility-api`, for accessible names.
An optional one-line adapter (`honeyguide/axe`) registers them on an existing axe-core
setup; axe-core is an optional peer dependency and is never bundled.

[docs/validation.md](./docs/validation.md) gives the corpus results that set the rule
set and its severities. The corpus has scripted browser-agent runs on 108 live
e-commerce sites (a rule-based agent, not a language model; corrected in 1.1).

### Safety

The audit has limits, and it sends requests only to the site that you name.
[SECURITY.md](./SECURITY.md) gives the full detail.

- The scanner resolves each destination and checks the address before it connects. It
  refuses loopback, private, link-local, carrier-grade NAT, multicast, reserved,
  documentation and cloud-metadata addresses, in IPv4, IPv6, IPv4-mapped IPv6 and NAT64
  form.
- The scanner follows each redirect itself and checks each hop, so a public origin cannot
  send the scanner into a private network.
- The scanner reads each response body as a stream, counts the bytes and cancels the read
  at the limit. It does not trust `Content-Length`.
- A scan has a wall-clock deadline, a byte budget and a request budget. You can set each
  limit. An `AbortSignal` stops a scan, and a circuit breaker stops requests to an origin
  that fails.
- The scanner sends no POST request unless you pass `--probe`. Under `--probe`, the
  scanner sends a request to an MCP endpoint that the documents of the target name only
  when the endpoint has the same origin, when you name its host (`probeEndpointHosts`), or
  when you pass `--probe-cross-origin`. A call to a tool that does not exist grades the
  error contract, and it needs a second option.

### Engineering

- TypeScript with `strict` and more compiler checks, for example
  `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. Types are generated from
  the source, so they cannot drift from it.
- Six runtime dependencies: parse5, robots-parser, dom-accessibility-api,
  content-security-policy-parser, undici and `@apidevtools/swagger-parser`.
  `scripts/check-package.mjs` fails CI and the release when the list changes.
- parse5 parses the server HTML, so the checks do not pattern-match it.
- Public entry points validate their arguments and throw typed errors with stable codes.
  An unknown option is an error.
- A check that cannot run reports `na` with `unmeasured: true` and an evidence string
  saying why, never a failure. An unmeasured check gets no points, so a scan that
  measured less never scores higher.
- The package needs Node 24 or later. CI runs the tests on Node 24 and 26. The tests
  include a security suite and property tests that keep the cost of hostile input
  linear.

### CLI

`npx honeyguide <domain>` with `--json`, `--format`, `--sarif`, `--dom`,
`--no-style-sheets`, `--probe`, `--probe-cross-origin`, `--probe-error-contract`,
`--no-ua-probes`, `--allow-private-addresses`, `--timeout`, `--deadline`,
`--fail-on=<tier|score>` and `--baseline`. `honeyguide explain <check-id>` prints the
guidance of one check, and `honeyguide verify <domain> <check-id>` runs one check. The CI
gate compares the tier that the report shows, so `--fail-on=struggling` passes a report
that shows `operable`. Without `--fail-on`, the gate is `not-ready`. With `--dom`, the
text, JSON and Markdown output name each DOM rule that threw, with its error count.
