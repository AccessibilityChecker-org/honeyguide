# Architecture

A map of the codebase and the reasoning behind the parts that are not obvious.
Read this before adding a check, a rule, or anything that makes a request.

## Layout

```
src/
  errors.ts          Error taxonomy. Everything thrown deliberately has a stable `code`.
  validate.ts        Runtime validation for values crossing a trust boundary.
  severity.ts        The agent-impact scale, and its mapping onto axe's scale.

  html/
    document.ts      Queryable document model over parse5's tree.

  net/
    ip.ts            IP parsing and CIDR classification.
    url-policy.ts    The one place that decides whether a destination may be contacted.
    budget.ts        Deadline, byte budget, request budget, cancellation.
    http-client.ts   The only outbound path: manual redirects, streaming caps, retries.

  core/engine.ts     The DOM rule engine.
  rules/             The eight element-level rules, one file each.
  registry.ts        The rule registry: the single source of truth.
  adapters/axe.ts    Optional front end for teams already running axe-core.

  readiness/
    types.ts         Every shape the audit produces or consumes.
    context.ts       Fetches what a scan needs, once, and parses it.
    checks/          The 37 site-level checks, grouped by category.
    emerging.ts      Signals too new to require.
    guidance.ts      The fix catalog: problem, meaning, steps, examples.
    mcp-probe.ts     The opt-in live MCP quality suite.
    index.ts         Orchestration, option validation, scoring, tiers.

  cli/
    args.ts          Argument parsing and the CI gate. No I/O, fully unit-testable.
    main.ts          The command. Returns an exit code; it never calls process.exit.
    dom-scan.ts      Starts the child process of --dom and stops it at a limit.
    dom-child.ts     The child process: jsdom and the DOM rules. Sends no request.

  browser.ts         The browser entry point, bundled to dist/browser/honeyguide.js.
  net/pinned-fetch.ts  Default Node transport: undici, connecting only to the validated address.
```

`bin/honeyguide.js` is a shim that calls `main()` and sets `process.exitCode`. Everything
worth testing is therefore reachable in-process.

## Why parse5 reads the HTML, and not a parser of our own

The readiness checks read raw server HTML, and the only honest way to read HTML is to
parse it. Pattern matching is fine right up until it is not:

- `<a href="/x" title="a>b">` ends the tag early
- `if (a < b)` in prose looks like a tag opening
- `</div>` inside a JavaScript string looks like markup
- one unclosed quote swallows the rest of the document

None of these are exotic; all four occur on ordinary sites, and each one produces a wrong
measurement rather than an error, which is the worst failure mode a measurement tool has.

Parsing is parse5's — the reference WHATWG HTML parser, the one jsdom is built on. An
earlier version carried its own tolerant tokenizer and tree builder to keep runtime
dependencies at zero, and it was the single largest source of defects in the codebase:
quadratic raw-text scanning, offsets shifted by a Turkish `İ`, `</script/>` left open,
`<//>` rendered as text, an entity table read through the prototype chain. Each was a
solved problem in a spec-complete parser, and each fix produced a regression the next review
found. So `src/html/document.ts` now decides only what to READ out of the tree — which
elements render text, which are chrome, what counts as the page's own copy — and
`test/properties/browser-parity.test.ts` holds that reading to what a browser renders. The
same reasoning picks `robots-parser` for robots.txt, `dom-accessibility-api` for accessible
names, `content-security-policy-parser` for CSP, and undici for the transport: none of them
has dependencies of its own, and every one replaces a class of bug this project had. The
sixth runtime dependency, `@apidevtools/swagger-parser`, reads OpenAPI in JSON and YAML,
and brings ajv and json-schema-ref-parser with it.

The DOM rules do not use any of this. They run against a real document (browser, jsdom,
Playwright) where real DOM semantics are available.

## Why there is a browser bundle

Running the rules inside a page needs the rules to BE in the page. The tempting shortcut
is to serialise them with `toString()` and rebuild them with `new Function` on the other
side, and it does not work: a rebuilt function has none of the module's imports and none
of its lexical bindings, so a rule that calls a shared helper throws `ReferenceError` the
moment it runs. It is also dynamic code compilation, in someone else's page, for no gain.

So `src/browser.ts` is bundled into one self-contained script. Loading it is
`page.addScriptTag`, and calling it is `window.Honeyguide.scanSerializable(document)`.
A service embedding this writes the same two lines rather than wiring each rule across the
boundary.

The build refuses to emit a bundle containing `require(`, `node:` specifiers, `process.`
or the readiness audit, because that script runs in pages Honeyguide does not own.
`test/integration/browser-bundle.test.ts` loads the built file into a jsdom page as a real
script tag and asserts every rule produces a result, which is what a rebuilt-from-string
rule cannot do.

## Why the network layer is its own module

A scanner that fetches whatever a target tells it to fetch can be pointed at
`169.254.169.254` and read cloud credentials, or at `127.0.0.1:6379` and talk to Redis.
That is not a hypothetical: the natural implementation, `fetch(url, { redirect: 'follow' })`,
has exactly this property, because the redirect is the target's choice.

So every outbound request goes through `HttpClient`, which:

- validates each destination through `UrlPolicy` **including every redirect hop**, which
  is why automatic redirect following is switched off
- reads bodies as a stream against a byte counter, cancelling at the cap, rather than
  buffering first and measuring afterwards
- draws on a shared `ScanBudget` for deadline, total bytes and total requests
- retries only genuinely transient failures, with capped jittered backoff
- retries an HTTP 429 once, after its `Retry-After` time when that time is at most 5 s
  and inside the scan deadline; a second 429 becomes a `rate-limited` failure
- gives up on an origin that keeps failing, instead of hammering it

Failures are values, not exceptions: a check needs to say "the homepage answered 503"
without a try/catch around every call. `HttpResponse.failure` is non-null when no usable
HTTP response was obtained, and `status` is 0. The one exception is `rate-limited`: it
keeps the 429 status, and the checks that read it are reported unmeasured.

The limits of this design, in particular DNS rebinding between validation and connection,
are written down in [SECURITY.md](../SECURITY.md) rather than left to be discovered.

## Validation and error handling

TypeScript checks the code that is compiled. It cannot check what a JavaScript caller
passes at runtime, what a network response contains, or what `JSON.parse` produced. Three
rules follow from that:

1. **Public entry points assert.** `scanDom`, `checkReadiness` and the axe adapter validate
   every argument and throw a typed error naming the parameter. Unknown option keys are an
   error, not a silent no-op, because a typo in a CI gate is a gate that does not gate.
2. **Remote data narrows.** Anything that came off the network goes through the `as*` and
   `parse*` helpers in `validate.ts`, which return `undefined` rather than throwing.
   `recordValues(x)` exists because `Object.values("abc")` returns the characters, which is
   a silent wrong answer when `x` came from someone else's server.
3. **Failures degrade, and say so.** A check that cannot run is reported as `na` with
   `unmeasured: true` and an evidence string explaining why, never as a `fail`. It earns
   nothing and stays in the denominator, so a partial scan's score is a lower bound on the
   complete one; a spent deadline is a fact about the scan, not a finding about the site.

## Scoring

Weights live on the check definitions. Core weights must sum to 75, which a test enforces:
if you add a core check you have to rebalance, deliberately. `impact` is derived from
weight and bucket rather than judged separately, so severity can never contradict the
score. The readable floor is the one editorial override, and it is applied in one function
with a comment explaining why.

## Adding things

**A DOM rule**: one file in `src/rules/`, registered in `src/registry.ts`, tested in
`test/unit/rules.test.ts`, docs regenerated with `npm run docs`.

**A readiness check**: one entry in the matching `src/readiness/checks/*.ts` file, plus a
`GUIDANCE` entry (a test fails without one), plus a test. If it needs a document that is
not fetched yet, add one line to `RESOURCE_PATHS` in `types.ts` and update the README's
"What the scanner sends to your site".

**Anything that makes a request**: use `context.http`. Do not call `fetch` directly; that
is the whole point of the network layer.

## Toolchain

```bash
npm ci
npm run check     # typecheck, lint, format check, unused code, tests
npm run build     # tsc to dist/, then the browser bundle
npm test          # runs the TypeScript tests with Vitest
```

Tests are TypeScript and run against the real sources, so they exercise what ships.
Lint enforces readability as well as correctness: identifiers of one character, functions
past a complexity budget and several statements on a line are build failures.
