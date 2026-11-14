# How Honeyguide is tested

The unit and integration suites under `test/unit`, `test/integration` and
`test/security` test features. The suites under `test/properties` test **classes of
defect**: each enumerates every place a kind of bug could live and asserts the
property that rules it out, so a new instance fails the moment it is written,
whether or not anyone thinks to look for it.

This document explains why the property tests exist, what each one covers, and the two
rules that govern changes to hot paths and parsers.

`test/integration/browser-findings.test.ts` keeps jsdom and a browser in agreement. The
suite has no browser, so `test/fixtures/browser-findings.json` holds small documents with
the findings that Chrome gave for each, and the test compares a jsdom scan with them.
`npm run record:browser-findings` records them again with a local Chrome, and needs no
other package. Record again after a change to a rule or to a document, and read the diff.

## Why property tests

Review found the same bugs repeatedly in different places. Catastrophic regular
expression backtracking was fixed in one pattern and then found in three more;
a `toLowerCase()` offset desynchronisation was fixed in the tokenizer and then
reintroduced in a URL scanner; duplicate-header parsing was fixed for CSP and
then found for two other headers. Fixing an instance leaves the class open.

So a defect is not closed when the reported line is fixed. It is closed when
every other instance of its class is fixed in the same change, and something
mechanical prevents the next one. In order of preference:

1. **Make it impossible.** Change the shape of the code so the class cannot
   recur — a bounded scan instead of a backtracking pattern, a permit handed
   over instead of a counter re-checked.
2. **Make it fail automatically.** A property test that enumerates every site of the
   class and asserts the property.
3. **Make it visible.** A comment stating the invariant and the incident that
   produced it, so the next reader knows what the shape is for.

## The property tests

`npm run test:properties` runs them alone; `npm test` includes them. They are keyed on
**what a defect depends on**, not on the feature it lives in:

| test                 | property                                                                                                                                                                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `regex-cost`         | Every regular expression literal in `src/` — read out with the Oxc parser, not a regex — keeps a linear cost on 50,000 characters of adversarial filler, including every contiguous join of the pattern's own literal runs (the killer input for `/Access denied \| .*/` is its own prefix, repeated).         |
| `text-body-cost`     | Everything that reads a site-controlled text body (`llms.txt`, `robots.txt`, `AGENTS.md`, the well-known JSON documents) keeps a linear cost, plus whole scans where every such document is hostile. Keyed on the _file_ so that replacing a regex with a hand-written scan cannot move the code out of reach. |
| `cost`               | Linear cost on every synchronous hot path — parser, engine, rules, script stripper — over pathological page and DOM shapes. Synchronous work cannot be interrupted by a deadline, so this is the only bound it has.                                                                                            |
| `browser-parity`     | On malformed markup, `HtmlDocument.text` matches what a browser parser renders (jsdom is the reference). Source markup must never reach the text a check measures. The two constructs that the earlier parser read differently are asserted too.                                                               |
| `offsets`            | Parsing is structurally invariant under characters that change length when case is folded (`İ`, `K`, `ß`, astral characters, BOM, NBSP), spliced into every construct.                                                                                                                                         |
| `address-classes`    | Every special IPv4 range, in all four IPv6 wrappings that can carry it, classifies as the address it reaches and is refused by the URL policy whenever the bare address is.                                                                                                                                    |
| `concurrency`        | `maxConcurrent` is a real bound: peak in-flight requests, measured from inside the fetch stand-in, across interleavings and microtask chain depths — and the limit is actually reached, so a serial implementation cannot pass by accident.                                                                    |
| `evidence`           | Every check's evidence string, over nine site shapes, carries no placeholder, no `undefined`/`null`/`NaN`, no bare status code, no `HTTP 0`, cites no fallback page as real, and is marked `unmeasured` whenever the request it needed was never sent.                                                         |
| `score-monotonicity` | Over a descending ladder of request budgets, the score, the tier and every profile are non-increasing: a partial scan never reads better than a complete one.                                                                                                                                                  |
| `equivalence`        | Differential cases for behaviour-preserving rewrites, each comparing the current implementation against the one it replaced.                                                                                                                                                                                   |
| `dom-scan-cost`      | The cost of the DOM scan grows in proportion to the page. Each case scans one page and a smaller page and compares the two costs. No case asserts a duration.                                                                                                                                                  |
| `dom-scan-results`   | The findings of the DOM scan for a corpus of documents equal the recorded findings in `test/fixtures/dom-scan-results.txt`: the element, the order, the data and the message.                                                                                                                                  |
| `style-sheet-cost`   | The cost of a hostile external style sheet in `honeyguide --dom` grows in proportion to its size. The test loads each sheet at two sizes and compares the two durations.                                                                                                                                       |

### Calibration

Two things about the cost property tests are deliberate and easy to undo by accident.

A cost test asserts no duration. It compares the CPU time of one input with the CPU time
of an input that is 32 times smaller. Linear work then costs 32 times more and quadratic
work costs 1,024 times more, on every machine (`test/support/cost.ts`).

Input sizes are calibrated, not maximal. A test-runner timeout cannot interrupt
synchronous work, so each input is small enough that a quadratic version still
finishes.

The work under test must be inside the measurement. `HtmlDocument.parse` is eager;
measuring only the reads that follow it once left the parser entirely
unmeasured while the case named for the parser stayed green.

## Validating a property test

A property test that passes because it tests nothing is worse than none, because it also
stops people looking. Every property test here was validated by reintroducing the defect
it was written for and confirming it goes red. The table gives the result at the time of
each check; the cost tests measured a duration then:

| test                 | defect reintroduced                                  | result         |
| -------------------- | ---------------------------------------------------- | -------------- |
| `regex-cost`         | `/Access denied \| .* used Cloudflare/`              | 711ms          |
| `regex-cost`         | `/(?:^\|\n)\s*#{1,6}\s.*\bapi\b/`                    | 13.6s          |
| `regex-cost`         | `/^\s*(?:```\|~~~)/m` fence count                    | 13.6s          |
| `regex-cost`         | `/\]\((https?:\/\/[^)\s]+)\)/g`                      | 1.5s           |
| `text-body-cost`     | the `](` backtracking regex                          | 26.9s          |
| `text-body-cost`     | the quadratic scan that replaced it                  | 1.1s           |
| `cost`               | `[...parent.children].filter().indexOf()`            | 11.9s          |
| `cost`               | hidden-text test re-run per child                    | 6.5s           |
| `cost`               | label index rebuilt per node                         | 22.3s          |
| `browser-parity`     | `<?xml …?>` emitted as text                          | 3 cases        |
| `browser-parity`     | truncated tag emitted as text                        | 4 cases        |
| `browser-parity`     | nameless end tag emitted as text                     | 3 cases        |
| `browser-parity`     | unclosed `<a>` nesting                               | 2 cases        |
| `offsets`            | (historical) a tokenizer searching a lowercased copy | `İ` everywhere |
| `offsets`            | URL scanner searching a lowercased copy              | `İ` prefix     |
| `address-classes`    | `::`/`::1` exception on the embedded bytes           | 2 wrappings    |
| `concurrency`        | the increment-after-await gate                       | peak 2 of 1    |
| `evidence`           | `llms-txt` reporting `HTTP 200`                      | 6 site shapes  |
| `evidence`           | `/cart` credited on a catch-all                      | 1 site shape   |
| `evidence`           | a never-sent user-agent probe graded as fail         | 1 budget       |
| `evidence`           | `parseJsonBody` ignoring `response.ok`               | 1 body         |
| `score-monotonicity` | unmeasured checks dropped from the divisor           | 3 site shapes  |

Do this for any new property test, and when a reintroduction does **not** turn the property test
red, the property test is the thing that is wrong. The first version of `concurrency`
passed against the very gate it was written for, because its interleaving was
three microtasks deep and the defect needed twenty.

Vitest runs the TypeScript sources and the fixtures directly. There is no compiled
copy of the tests, so a property test cannot report on stale output.

## Two rules for changes

### Differential tests for behaviour-preserving rewrites

When a change is meant to preserve behaviour — replacing an algorithm with a
faster one is the common case — keep the old implementation, assert the two
agree over a corpus wide enough to include the awkward inputs, and only then
delete it. `test/support/differential.ts` has the helper and the list of
awkward characters. This is not optional for algorithm swaps: verifying only the
symptom that prompted the rewrite ("it is fast now") is how a quadratic
tokenizer was replaced with one that produced the right tokens for every input
except those containing `İ`.

Two things make a differential case real. At least one side must reach
production code — two test-local reimplementations agreeing with each other
proves nothing about `src/`. And the case must fail under mutation: change the
function it protects and watch it go red. `assertSameBehaviour` refuses a pair
whose two sides are the same function, but that catches only the literal
shape; mutation is the check.

### Review the previous change first

Fixes introduce bugs at a measurable rate here, and a rewrite is riskier than
the defect it removes. A review of new work starts with the last change — its
differential tests as evidence — before it looks for anything else.
