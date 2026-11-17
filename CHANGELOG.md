# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/). Semantic Versioning.

Scoring weights and tier thresholds may be recalibrated in minor versions. The report has a
format version (`version`), and this file lists each calibration change. Such a
change increases the `scoringVersion` of the report.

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
  without running a scan (`GUIDANCE` from `honeyguide/readiness`).

### The DOM rules

`import { scanDom } from 'honeyguide'`. Eight element-level rules that run against a real
document and name the node that stops an agent, each with an `agentImpact` severity
(blocker, serious, moderate, advisory). `scanDom` is synchronous and sends no request. The rules use
one library, `dom-accessibility-api`, for accessible names. An optional one-line adapter
(`honeyguide/axe`) registers them on an existing axe-core setup; axe-core is an optional
peer dependency and is never bundled.

[docs/validation.md](./docs/validation.md) gives the corpus results that set the rule
set and its severities. The corpus has real browser-agent runs on more than 100 live
e-commerce sites.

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
that shows `operable`. Without `--fail-on`, the gate is `not-ready`.

### Changes before the first release

These changes apply to the code that `main` had before the review, and that code was
never on npm.

#### Added

- Each report has `scoringVersion`, and `honeyguide/readiness` exports the same number
  as `SCORING_VERSION`. It is 3 now. It increases when a weight, a point total, a tier
  threshold or the pass condition of a check changes. `version` stays the version of the
  report format.
- `--format=markdown` prints the report as Markdown for a coding assistant. Each text
  that the scanned site controls is in a code block of one line and 200 characters at
  most. A backtick, a line break, a control character and each character that a person
  does not see become a visible escape. The report starts and ends with a note that the
  quoted text is data. `--format=json` is the same as `--json`, and `--format=text` is the
  default.
- `--sarif` (or `--format=sarif`) prints the report as a SARIF 2.1.0 log. The log has one
  result for each check that fails or passes in part. With `--dom`, it also has one result
  for each element that breaks a DOM rule. Each location is a URI relative to the origin
  of the site.
- With `--dom`, each entry of `dom.violations` in the `--json` report has `targets`: the
  CSS paths of the elements, 100 paths and 16,384 characters at most.
- The emerging signal `ai-preferences`: the homepage sends a `Content-Usage` header, or
  robots.txt has a `Content-Usage` rule, with a preference for `train-ai`, `ai-use` or
  `search` (draft-ietf-aipref-attach-05 and draft-ietf-aipref-vocab-08 of the IETF). A
  site that states a preference gets one emerging point, as for each other signal. The
  scan sends no new request.
- `honeyguide explain <check-id>` prints the guidance of one check and sends no request.
- `honeyguide verify <domain-or-url> <check-id>` runs one check on the homepage. It exits
  with code 0 when the check passes or does not apply, with code 1 when the check fails
  or passes in part, and with code 22 when the scan could not measure the check. A check
  that reads only the homepage costs one request. Both commands take `--json`.
- `verifyCheck(site, checkId)` in `honeyguide/readiness` is the same function for a
  program. It returns the new `CheckVerification` type.
- `checkReadiness`, `scanOrigin` and `scanPage` take an `onProgress` function. The scan
  calls it when it starts a step: the homepage, the other files of the site, the MCP
  session of `probe`, and each check. The new `ScanProgress` type describes a step.
  `await checkReadiness(url)` does not change.
- The CLI shows the current step of a scan on one line of stderr when stderr is a
  terminal, and erases the line before the report. A pipe and a log file get no such
  line.
- `--baseline=<report.json>` compares a scan with the `--json` report of an earlier scan.
  The CLI prints the score change and each check that has another status. It exits with
  code 1 when the score is lower. The `--json` report has the comparison under
  `baseline`, and `baseline` is `null` without the option. The CLI refuses a file that is
  not a report, and a report with another scoring version or with none. It then sends no
  request and exits with code 2.
- A site that blocks the scanner gets no score. When the homepage answers HTTP 401 or
  403, or with a bot challenge, the scanner makes no other request. It throws the new
  `TargetBlockedError` (`TARGET_BLOCKED`) with `access`, `status` and `vendor`. The CLI
  prints "could not scan". Before, the scanner graded the block page.
- A blocked page of a site that answers (`scanPage`) gets no score. The scan throws
  `TargetBlockedError`, and the message names the page. `vendor` names the
  bot-protection vendor when the response names it (Cloudflare, AWS WAF, DataDome,
  HUMAN Security, Akamai). Each report has `access: "ok"`.
- A captcha page with HTTP 429 is a block (`TARGET_BLOCKED`, CLI exit code 21), not a
  rate limit.

- With `--json`, the CLI prints one JSON document on stdout for each exit code. A run
  that gives no report prints `{ "error": { "code", "message" } }`, with `access`,
  `status` and `vendor` for a blocked site, `access` and `kind` for a site that gave no
  answer, and `reason` for a target that the URL policy refused. Before, stdout was
  empty and a CI job had to read stderr. stderr and the exit codes do not change.

- The package entry point exports each error class: `UrlRefusedError`,
  `TargetUnreachableError`, `BudgetExceededError`, `DeadlineExceededError`,
  `AbortedError` and `UnsupportedEnvironmentError`, next to `HoneyguideError` and
  `InvalidArgumentError`. A caller can use `instanceof` to tell the failures apart.
  The entry point also exports the type `HoneyguideErrorOptions`, which is the type of
  the options argument of each constructor.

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

- `finalUrl` in the report: the URL that answered after the homepage redirects. The CLI
  prints it under the site when it is not the URL that the user gave. A redirect to
  another path or domain can depend on the location of the scanner, so the report then
  carries a warning that says so. Compare `finalUrl` when two scans of one site differ.
- YAML OpenAPI documents. The scan also fetches `/openapi.yaml`, and it reads a YAML
  document at each OpenAPI path. `openapi-spec` and `openapi-quality` grade it as they
  grade a JSON document. This is one more request per scan. A document in which aliases
  multiply the values, or that is deeper than 100 levels, reads as "found but not
  parseable YAML". A YAML document that the byte cap cuts passes `openapi-spec` when the
  part that the scan read has the version key. The package has no new dependency.

#### Changed

- `scanDom()` and `scanSerializable()` of `honeyguide/browser` throw `InvalidArgumentError`
  when no global `document` exists, as `scanDom()` of `honeyguide` does. Before, they threw
  `ReferenceError`.
- Breaking for TypeScript callers: the new type `CheckId` is the union of the check ids.
  `ReadinessCheck.id` and the keys of `GUIDANCE` have this type, not `string`. To index
  `GUIDANCE`, use the `id` of a check, or narrow a `string` to `CheckId`. `audiencesFor`
  returns a `readonly` array.
- The ids in each list of `PROFILES` are in the order of `CHECKS`. The members of each list
  did not change.
- The evidence text of each check names the URL that the scanner requested and the
  response that it got, in plain words. For example, `llms-txt` said "no llms.txt (HTTP
  404)" and now says "https://example.com/llms.txt answered HTTP 404". The guidance texts
  (`problem`, `meaning`, `steps` and the labels of the samples) and the `remediation`
  texts are short, literal sentences with no figures of speech. The check ids, the
  statuses and the field names do not change. A caller that compares an evidence text
  with a fixed string must update that string. The evidence of `sitemap` and of the
  `webmcp` signal does not change.
- Scoring: `a2a-agent-card` and `agents-json` are in the new check bucket `emerging` with
  weight 0. Each of 44 real sites failed both checks, so a missing document said nothing
  about a site. The report still has the status and the guidance of each check. The
  score and the audience scores do not count them. The 25 extended points now come from
  the other extended checks, so the score of a site that has neither document rises by
  1.1 at most. `CheckBucket` has the new value `emerging`. This change increases
  `scoringVersion` from 1 to 2.
- Scoring: `agent-ua-reachability` sends two more probes, as Google-Agent and as
  Meta-ExternalFetcher, with the user-agent strings that Google and Meta document. A
  default scan thus sends about 47 requests, and not 45. A site whose WAF blocks one of
  the two agents and none of the other three now gets `partial` where it got `pass`. The
  robots.txt check does not score the two tokens, because their providers say that the
  agents can ignore robots.txt. A robots.txt group for one of the two counts for the
  emerging signal `explicit-ai-policy`. This change increases `scoringVersion` from 2 to 3.
- Breaking: Honeyguide now needs Node 24 or later. Node 18 and 20 are past their end
  of life, and Node 22 gets only maintenance fixes. CI runs the tests on Node 24 and 26.
  On Node 18, 20 or 22, stay on 1.0.0.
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
- **Breaking:** the CLI has one exit code for each failure. Before, exit code 2 meant a
  wrong argument and also a site that the scanner could not reach. Codes 0 and 1 keep
  their meaning, and 2 is a wrong argument only. 20 is a site that gave no answer, 21
  is a site that blocked the scanner, and 22 is a scan that did not finish. A CI job
  that reads exit code 2 as "scan failed" must read 20, 21 and 22 too. `--help` and the
  README list the codes.
- **Breaking:** a scan that the caller aborts with `signal` rejects with `AbortedError`
  (`ABORTED`), at each phase of the scan. Before, it rejected with
  `TargetUnreachableError` or `BudgetExceededError`, or gave a report with unmeasured
  checks. The CLI stops a scan on Ctrl-C (SIGINT), prints `[ABORTED]` and exits with
  code 130.
- **Breaking:** a host name that does not resolve, or that resolves to no address, makes
  the scan throw `TargetUnreachableError` (`TARGET_UNREACHABLE`) with `details.kind`
  `dns`. The text tells the user to check the domain. Before, the scan threw
  `UrlRefusedError` (`URL_REFUSED`) with `reason` `dns-failure` or `dns-empty`, and the
  text said "will not scan". The CLI exit code stays 20.
- **Breaking:** the error class `UrlBlockedError` is now `UrlRefusedError`. Its `code`
  is `URL_REFUSED`, not `URL_BLOCKED`. The `failure.kind` of a request that the URL
  policy refused is `refused`, not `blocked`. The word "blocked" stays free for a site
  that blocks the scanner.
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
  The scan stops with `TARGET_BLOCKED` and exit code 21 when the final URL carries a
  URL of the site as the place to return to. Before, the scan graded the files of the
  consent host and gave a score.
- After a redirect to another site, `trust-pages` asks the host in the URL for `/about`,
  `/contact` or `/privacy` when the final host has no such page with content. A page counts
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
- One table holds the required fields of each well-known JSON document. Every check that
  reads a document uses this table. OAuth protected resource metadata counts only with
  `resource`, as RFC 9728 requires. `authorization_servers` or `scopes_supported` alone
  no longer count. `resource` alone no longer counts as authorization server metadata.

- API detection is stricter. A `developer.` or `api.` host counts only as a subdomain of
  the scanned site: the host where the homepage landed, without `www.`. A link to
  `developer.chrome.com` from `astro.build` no longer gives Astro an API. API prose such
  as "API reference" counts only with a link to an API document or an `api.` host. A
  `graphql` or `swagger` path counts only at the root or under `/api`. A documentation
  site such as MDN gets `na` on the four API checks, not `fail`.

- Breaking: `ScanContext.home` is renamed to `ScanContext.page`. The field holds the
  response for the scanned page, which is the origin homepage only on a homepage scan.
  `ScanContext.originHome` holds the origin homepage. Code that reads `context.home` must
  read `context.page`, or `context.originHome` when it needs the homepage.
- A scan parses each page body once. Before, each rule that read the homepage, the
  soft-404 page, a trust page, `/pricing` or `/cart` parsed that body again. The report
  does not change.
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
  address policy and the budgets. jsdom sends no request. It follows an `@import` rule in
  a sheet of the page. Limits: 100 sheets, 4 MiB for one sheet, 8 MiB for one page, 4
  origins other than the page. `--no-style-sheets` turns the requests off.
- `honeyguide --dom` reports `dom.readStyleSheets`, `dom.unreadStyleSheets`,
  `dom.requests` and `dom.hosts`: the sheets that it applied, the sheets that it could
  not read, the requests of the DOM phase, and each host that got one. The text report
  keeps the note "Not measured without a browser" for the unread sheets.
- `honeyguide --dom` runs jsdom in a child process with a heap of 1,536 MB, and stops it
  at the `--deadline`. Before, an inline `<style>` of 272 kB made the command use 3 GB or
  stop with an out-of-memory error, and no deadline applied while jsdom ran. The audit
  result now prints when a limit stops the DOM phase. The `dom` result then has an
  `error` and a new field `dom.stopped`: `memory` (the page was too large) or `deadline`.
  The exit code is then 22. Ctrl-C in the DOM phase gives `ABORTED` and exit code 130,
  with no report.
- The pinned transport uses undici 8. Over HTTPS, a scan now also accepts zstd
  compression. The scan stays on HTTP/1.1.
- The OpenAPI checks use swagger-parser 13. A `$ref` to `__proto__` is now a missing
  reference in the `openapi-quality` evidence.
- The HTML parser is parse5 8.1.1, which fixes crashes and slow parses on hostile markup.

- The progress line of the CLI on stderr says "about 45 requests". Before, it said "about 45
  polite requests".

#### Fixed

- The `html` of a finding escapes the text of an element that it cuts at 80 characters.
  Before, only shorter text was escaped.
- The URL policy refuses a local name that ends with the dot of the DNS root, before
  DNS. Before, only the name without the dot got the `local-hostname` refusal.
- The URL policy refuses each IPv6 address outside global unicast (2000::/3), and the
  reserved blocks 2001::/23 and 3fff::/20 inside it. Before, the policy took an IPv6
  address for public when no block of its list matched.
- With `--probe`, the JSON-RPC request of `mcp-discovery` to `/api/mcp` stays on the
  probe origin. Before, the request followed a redirect to another origin. The MCP
  session requests already had this limit.
- With `--probe`, `mcp-tool-security` reads an MCP tool description in linear time.
  The words "send", "post" or "fetch" count only within 200 characters of "before
  using any" or "before calling this".
- An OpenAPI document with a long list of objects is not validated, because the
  validator compares each object of such a list with each other object. The limit is 10
  million comparisons (one list of 3,162 objects). `openapi-quality` reports "a list of
  objects is longer than the scanner validates".
- The scanner gives the library 3 seconds to resolve the `$ref` values of one OpenAPI
  document. A document that needs more is not validated, and `openapi-quality` reports
  "its references resolve to more values than the scanner validates". Before,
  `--deadline` did not stop the library.
- A response body that a connection reset cuts short is now a `network` failure. Before,
  a streamed body gave the partial content as a complete page (or a false `budget`
  failure), and a fetch without a stream gave an empty page with status 200. The client
  retries the failure, and the failure counts toward the circuit breaker of the origin.
- A check with the status `na` (not applicable or not measured) no longer carries
  `remediation` or `guidance`. The report gave fix steps for things the scanner did not
  see.

- A host that does not answer now fails after two request timeouts (the request and its
  retry), not after a 10-second connect timeout for each of its addresses.
  `--timeout=3000` stopped after 24 seconds and now stops after about 7. The message
  gives the number of attempts, for example "request exceeded 3000ms; 2 attempts".

- The CLI prints each control character in text from the scanned site in a visible
  form, such as `\x1b`. Before, a site could send terminal escape sequences in a
  document or a certificate name, and so move the cursor, erase lines or set the window
  title. The CLI also prints each Unicode bidirectional control character in a visible
  form, such as `\u202e`, so a site cannot show a name in an order that differs from
  its bytes. Letters of a right-to-left script stay as they are. A backslash in that
  text prints as `\\`. With `--json`, DEL, the
  C1 control characters and the bidirectional control characters get a `\u` escape, and
  a JSON parser reads the same text.
- A site that answers HTTP 429 no longer reads as a site without the resource. The HTTP
  client retries a 429 once, after the `Retry-After` time when that time is at most 5 s
  and inside the scan deadline. When the retry also gets 429, or the wait is too long,
  the checks that need the response are `unmeasured`, and the report adds a "rate
  limited" warning. A homepage that stays rate limited stops the scan with
  `TARGET_UNREACHABLE`. A 429 that only the AI user-agent probes get, while the
  scanner's own requests get answers, still counts as a block. A retry waits
  outside the concurrency limit, so one wait does not hold back other requests.
- A homepage request that reaches its timeout no longer tells the user to check the
  domain. The error text is "the site does not answer automated requests".
- `http-accessibility` reads a bot challenge from the response headers too
  (`cf-mitigated`, `x-amzn-waf-action`). A page with real text that quotes a challenge
  phrase is no longer a challenge page.
- A connection that resets during a response body is a network failure. The HTTP
  client returned the part that arrived as a complete response, or reported a spent
  byte budget. A homepage that reset this way stopped the scan with `BUDGET_EXCEEDED`
  and the advice to raise `maxTotalBytes`. It now stops the scan with
  `TARGET_UNREACHABLE`.

- `trust-pages` finds the about, contact and privacy pages that the homepage links to on
  the same origin. When no link names a page, the scan tries the fixed root paths, and
  then the primary path under the locale prefix of the homepage URL. MDN keeps its about
  page at `/en-US/about`, and the scan reported it as missing. A stub or a copy of the
  homepage does not stop the search, so a thin linked page cannot hide a real `/about`.
  The scan requests a linked page once when the interior sample also picks it. A page
  scan no longer credits a copy of the homepage as a trust page.

- On a page scan, `pricing-discoverable` and `cart-reachable` compare `/pricing` and
  `/cart` with the origin homepage, not with the scanned page. A page scan credited a
  copy of the homepage at these paths. A homepage scan of the same site did not.

- On Node 26, a scan of an `https://` URL with an IP address as the host failed before
  the TLS handshake. The transport now sends no server name for an IP address.
- `HtmlDocument.parse` threw a `RangeError` on two low surrogates in a row. It now reads
  them as text.
- `HtmlDocument.parse` takes the nesting depth from the parsed tree. A page that hid each
  end tag in a comment, a CDATA section, a `<?` body or an attribute value nested without
  a limit. A scan of such a page took more than 6 seconds. A table of more than about 500
  rows without `</tr>` end tags lost the cells of the later rows. The limit of 512 levels
  now counts `<html>` and `<body>`.
- `scan()` and `honeyguide --dom` took too long on a deep page, on a long form and on a
  long row of sibling elements. The cost of the DOM rules now grows in proportion to the
  page, and the findings are the same. With jsdom 31, a page of 20,000 elements below 500
  levels takes about 1 second in the rules, not 3.7 seconds. With jsdom 25, the same page
  takes about 10 seconds, not 18 seconds. jsdom 25 reads the whole page for each button
  and all the ancestors for each computed style.

- `--dom` stops at 512 levels of nesting, where an HTML parser in a browser stops. The
  cost of the DOM scan is quadratic in nesting depth. A 60 KB page of nested elements
  with click handlers ended the DOM scan with a stack overflow.
- The scan reads an OpenAPI document up to `maxResponseBytes` (2 MB by default). It read
  512 KB. The scan finds the `openapi` key anywhere in the document.
- When an OpenAPI document is larger than the cap, `openapi-spec` passes and its
  evidence says that the scanner read the first part only. `openapi-quality` is
  unmeasured, and its evidence says that the document is larger than the cap. The two
  checks were "not parseable JSON" or not applicable.
- A cut body counts as an OpenAPI document when it starts as a JSON object, and it has
  the `openapi` key or a JSON content type. For each other cut body, the two checks are
  unmeasured.
- An HTML page at an OpenAPI path is not a document.
- An OpenAPI 3.2 document no longer reads as "not valid OpenAPI". The validator has no
  schema for 3.2, so the evidence of `openapi-spec` and `openapi-quality` says that the
  scanner did not validate the document. The other measurements count.
- An OpenAPI 3.1 document with `components` and no `paths` is valid.

- `org-schema-completeness` and `json-ld` count each schema.org subtype of
  `Organization`, for example `GovernmentOrganization` or `Restaurant`. Before, only
  `Organization`, `OnlineStore`, `Corporation` and `LocalBusiness` counted.
- A page that answers with an HTTP error status fails the ten checks that read only
  its HTML. The evidence of each check states the status. Before, `img-alt-coverage`
  and `meta-robots-indexable` passed, and the other checks described an empty page.
- A homepage that loads Swagger UI is an API, so the API checks apply to it.
- An "API Reference" heading in `llms.txt` does not make a site an API. The
  documentation of a library has that heading. A link to an API path, or one of the
  terms `openapi`, `graphql`, `REST API` and `API endpoint`, still does.
