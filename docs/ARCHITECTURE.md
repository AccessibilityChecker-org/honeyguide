# Architecture

This document shows where the code is, and gives the reason for each part that is not
obvious. Read it before you add a check, a rule, or code that sends a request.

## Layout

```
src/
  errors.ts          The error classes. Each error that the code throws on purpose has a stable `code`.
  validate.ts        Runtime validation for values crossing a trust boundary.
  severity.ts        The agent-impact scale, and its mapping onto axe's scale.

  html/
    document.ts      Queryable document model over parse5's tree.

  net/
    ip.ts            IP parsing and CIDR classification.
    url-policy.ts    The one place that decides if the scanner can contact a destination.
    budget.ts        Deadline, byte budget, request budget, cancellation.
    http-client.ts   The only outbound path: manual redirects, size limits on streams, retries.
    pinned-fetch.ts  Default Node transport: undici, which connects only to the validated address.

  core/engine.ts     The DOM rule engine.
  rules/             The eight element-level rules, one file each.
  define-rule.ts     The factory for a DOM rule: one file has all parts of a rule.
  registry.ts        The list of rules. The docs and the axe adapter read it.
  adapters/axe.ts    Optional adapter for teams that run axe-core.

  readiness/
    report.ts        The public types: the options, the report and its parts.
    scan-types.ts    The internal types: the scan context and the shape of a check.
    catalog.ts       The public metadata of the checks and the emerging signals.
    context.ts       Fetches what a scan needs, once, and parses it.
    checks/          The 37 site-level checks, one folder each: definition, guidance, tests.
                     registry.ts lists the checks. guidance.ts is the fix catalog.
    emerging.ts      Signals for standards that are too new to require.
    analysis/        Helpers that read remote documents, one file for each topic. No function throws on its input.
    mcp/             The opt-in live MCP quality suite: discovery, session, RPC, SSE reader, grading.
    options.ts       Option validation.
    api.ts           checkReadiness, scanOrigin, scanPage, verifyCheck.
    pipeline/        The scan steps: transport, access, origin step, page report, check runner, coverage.
    scoring/         Tiers, buckets, audience profiles, the scoring version.
    index.ts         The public exports of the readiness entry point.

  cli/
    args.ts          Argument parsing and the CI gate. No input or output.
    main.ts          The command. Returns an exit code and never calls process.exit.
    dom-scan.ts      Starts the child process of --dom and stops it at a limit.
    dom-child.ts     The child process: jsdom and the DOM rules. Sends no request.
    markdown.ts      The report as Markdown, with each text of the site in a code block.
    sarif.ts         The report as a SARIF 2.1.0 log.
    baseline.ts      The --baseline option: the earlier report, and what changed.
    commands.ts      The output of `explain` and `verify`.

  browser.ts         The browser entry point, bundled to dist/browser/honeyguide.js.
```

`bin/honeyguide.js` calls `main()` and sets `process.exitCode`. A test can thus call the
full command in the test process.

## Design choices

- **Six runtime dependencies, and a check that refuses a seventh.** Each one is the
  reference implementation of a format that the scanner must read correctly: parse5,
  robots-parser, dom-accessibility-api, content-security-policy-parser, undici, and
  swagger-parser for OpenAPI. `scripts/check-package.mjs` fails CI and the release when
  the list changes.
- **parse5 for HTML.** The next section gives the reason.
- **One outbound path.** Each request of the readiness audit goes through one client.
  The client validates the destination on each redirect hop, stops a body at a byte
  limit, and uses a shared deadline and budget. A scanner that follows each redirect of
  the target lets the target send requests to an internal address.
- **Passive by default.** A tool that people run from CI must not send POST requests to
  production endpoints unless the user asks for it. Active probes need `--probe`.
  [requests.md](./requests.md) describes them.
- **Types at the boundaries too.** TypeScript checks the code that it compiles. It
  cannot check the value that a JavaScript caller passes, or the data that a server
  returns. The public entry points validate their arguments and throw errors with stable
  codes. The code narrows remote data and does not trust it. An unknown option is an
  error, and the code does not ignore it.

## Why parse5 reads the HTML, and not a parser of our own

The readiness checks read the raw HTML from the server. A pattern match on HTML gives a
wrong result in these cases:

- `<a href="/x" title="a>b">`: the `>` in the attribute ends the tag too early.
- `if (a < b)` in text: the `<` looks like the start of a tag.
- `</div>` in a JavaScript string: the string looks like markup.
- A quote that is not closed: the rest of the document becomes one attribute value.

Each case occurs on ordinary sites. Each case gives a wrong measurement and no error, and
a user cannot see a wrong measurement.

parse5 parses the HTML. It is the reference parser for the WHATWG HTML standard, and
jsdom uses it.

`src/html/document.ts` decides only which parts of the tree to read: which elements
give text, which elements are page chrome, and which text is the content of the page.
`test/properties/browser-parity.test.ts` compares that result with the text that a
browser gives.

The other libraries have the same reason: `robots-parser` for robots.txt,
`dom-accessibility-api` for accessible names, `content-security-policy-parser` for CSP,
and undici for the transport. None of them has dependencies of its own. parse5 brings
`entities`. The sixth runtime dependency, `@apidevtools/swagger-parser`, reads OpenAPI
in JSON and YAML. It brings ajv, json-schema-ref-parser and five small packages.

The DOM rules use none of this code. They run on a real document (in a browser, in jsdom
or in Playwright), which has the real DOM behavior.

## Why there is a browser bundle

To run the rules in a page, the code of the rules must be in the page. One short method
is to convert each rule to text with `toString()` and build it again with `new Function`
in the page. That method fails. A function that is built from text has none of the
imports of its module and none of its variables, so a rule that calls a shared helper
throws `ReferenceError`. The method also compiles code at runtime in a page that
Honeyguide does not own.

Thus the build bundles `src/browser.ts` into one script with no imports. A caller loads
it with `page.addScriptTag` and calls `window.Honeyguide.scanSerializable(document)`. A
service that embeds Honeyguide writes the same two lines, and does not connect each rule
by hand.

The script runs in pages that Honeyguide does not own. Thus the build stops when the
bundle contains `require(`, `import(`, `process.` or a `node:` specifier.
`test/integration/browser-bundle.test.ts` fails when the bundle contains the readiness
audit. The test also loads the built file into a jsdom page as a script tag, and asserts
that each rule gives a result.

## Why the network layer is its own module

A scanner that fetches each URL that a target names is a risk. The target can name
`169.254.169.254`, and the scanner then reads cloud credentials. The target can name
`127.0.0.1:6379`, and the scanner then sends data to Redis. The simplest implementation,
`fetch(url, { redirect: 'follow' })`, has this risk, because the target chooses the
redirect.

Thus each outbound request goes through `HttpClient`. The client does these things:

- It validates each destination with `UrlPolicy`, and each redirect hop too. For that
  reason, automatic redirects are off.
- It reads a body as a stream and counts the bytes. It stops the stream at the limit, and
  does not buffer the full body first.
- It takes the deadline, the byte total and the request total from one shared
  `ScanBudget`.
- It tries a request again only after a transient failure, with a delay that has a
  maximum and a random part.
- It tries a request again one time after an HTTP 429, after the `Retry-After` time. It
  does this only when that time is 5 seconds or less and is before the scan deadline. A
  second 429 becomes a `rate-limited` failure.
- It stops requests to an origin that continues to fail.

A failure is a value, not an exception. A check must be able to report "the homepage
answered 503" without a try/catch around each call. `HttpResponse.failure` is not null
when the client got no usable HTTP response, and `status` is then 0. The one exception is
`rate-limited`: it keeps the status 429, and the checks that read it are reported as
unmeasured.

[SECURITY.md](../SECURITY.md) gives the limits of this design, for example DNS rebinding
between the validation and the connection.

## Validation and error handling

TypeScript checks the code that the compiler sees. It cannot check the value that a
JavaScript caller passes at runtime, the content of a network response, or the result of
`JSON.parse`. Three rules follow:

1. **Public entry points assert.** `scanDom`, `checkReadiness` and the axe adapter
   validate each argument, and throw a typed error that names the parameter. An unknown
   option key is an error. If the code ignored an unknown key, a spelling error in a CI
   gate would switch the gate off, and nobody would see it.
2. **Remote data is narrowed.** Each value from the network goes through the `as*` and
   `parse*` helpers in `validate.ts`. These helpers return `undefined` or `null` and do
   not throw. `recordValues(x)` exists because `Object.values("abc")` returns the
   characters. That is a wrong result with no error when `x` comes from a server.
3. **A check that cannot run says so.** Such a check is `na` with `unmeasured: true` and
   an evidence string that gives the reason. It is never a `fail`. It gets no points and
   its weight stays in the denominator, so the score of a partial scan is a lower bound
   of the score of a complete scan. A deadline that ended is a fact about the scan, not
   a finding about the site.

## Scoring

The weight of a check is in its definition. The core weights must sum to 75, and a test
asserts this. When you add a core check, you must lower the weight of another core
check. The code calculates `impact` from the weight and the bucket, so the severity
cannot contradict the score. The readable floor is the one exception to the score. One
function applies it, and a comment in that function gives the reason.

## Adding things

**A DOM rule**: one file in `src/rules/`, an entry in `src/registry.ts`, tests in
`test/unit/rules.test.ts`. Then run `npm run docs` to generate the docs again.

**A readiness check**: one folder, `src/readiness/checks/<id>/`, with the definition, the
guidance and the tests. Add one import and one entry to `CHECK_DEFINITIONS` in
`checks/registry.ts`, and to `GUIDANCE` in `checks/guidance.ts`. The keys of `GUIDANCE`
are the `CheckId` union. If the check needs a document that the scanner does not
fetch yet, add one line to `RESOURCE_PATHS` in `scan-types.ts` and one line to
`RESOURCE_KINDS` in `context.ts`. Then update [requests.md](./requests.md).

**Code that sends a request**: use `context.http`. Do not call `fetch` directly, because
only the network layer applies the URL policy, the size limits and the scan budget.

## Toolchain

```bash
npm ci
npm run check     # typecheck, lint, format check, unused code, tests
npm run build     # tsc to dist/, then the browser bundle
npm test          # runs the TypeScript tests with Vitest
```

The tests are TypeScript and run on the sources, so they test the code that the package
contains. The linter also has rules for readability. It refuses an identifier of one
character and a function above the complexity limit. oxfmt puts each statement on its own
line.
