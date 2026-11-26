# How Honeyguide is tested

The tests under `test/unit`, `test/integration` and `test/security` test features. The
tests of one readiness check are in its folder, `src/readiness/checks/<id>/check.test.ts`. The
tests under `test/properties` test classes of defect. A property test lists each place
where one kind of defect can occur, and asserts the property that excludes the defect. A
new defect of that kind then fails a test when a person writes it.

This document gives the reason for the property tests, the property that each test
covers, and two rules for a change to a hot path or a parser.

## Agreement between jsdom and a browser

`test/integration/browser-findings.test.ts` compares a jsdom scan with the findings of
Chrome. The tests use no browser. `test/fixtures/browser-findings.json` holds small
documents and the findings that Chrome gave for each document.

`npm run record:browser-findings` records the findings again with a local Chrome. The
command needs no other package. Record again after a change to a rule or to a document,
and read the diff.

`test/integration/site-list-replay.test.ts` scans the recorded responses of 30 real sites,
and compares each score and each check status with `test/fixtures/site-list/expected.json`.
The scans send no request. The failure message names each site and each check that
changed. When each change is right, save the new results with
`npm run replay:sites -- --update`. `npm run record:sites` records the responses again.
[CONTRIBUTING.md](../CONTRIBUTING.md#validation-tools) describes the three commands.

## Why property tests

The same defects came back in different places:

- A regular expression with catastrophic backtracking was corrected in one pattern. Three
  more patterns had the same defect.
- A `toLowerCase()` call moved the offsets in the tokenizer. After the correction, a URL
  scanner got the same defect.
- The parser of the CSP header read a duplicate header incorrectly. Two other headers had
  the same defect.

A correction of one instance does not close the class. A defect is closed when each
instance of its class is corrected in the same change, and when a check prevents the next
instance. Use the first of these options that is possible:

1. **Make the defect impossible.** Change the structure of the code. For example, use a
   scan with a limit in place of a pattern that backtracks.
2. **Make the defect fail a test.** Write a property test that lists each place of the
   class and asserts the property.
3. **Make the defect visible.** Write a comment that states the invariant and the reason
   for the structure.

## The property tests

`npm run test:properties` runs the property tests alone. `npm test` runs them with the
other tests. Each test is named for the cause of a defect, not for a feature:

| Test                 | Property                                                                                                                                                                                                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `regex-cost`         | Each regular expression literal in `src/` keeps a linear cost on 50,000 characters of hostile text. The test reads the patterns with the Oxc parser. The hostile text includes each sequence of literal parts of the pattern, repeated.                                                                    |
| `text-body-cost`     | Each function that reads a text body from the site (`llms.txt`, `robots.txt`, `AGENTS.md`, the well-known JSON documents) keeps a linear cost. So does a full scan in which each of these documents is hostile. The test is bound to the file, so a scan without a regular expression is also in the test. |
| `cost`               | Each synchronous hot path keeps a linear cost on hostile pages and DOM structures: the parser, the engine, the rules and the script stripper. A deadline cannot stop synchronous work, so this test is the only limit on that work.                                                                        |
| `browser-parity`     | For malformed markup, `HtmlDocument.text` is equal to the text that a browser parser gives. jsdom is the reference. Source markup must not get into the text that a check measures.                                                                                                                        |
| `offsets`            | The parser gives the same structure when the markup contains a character that changes length in lower case (`İ`, `K`, `ß`, astral characters, BOM, NBSP). The test puts each character in each construct.                                                                                                  |
| `address-classes`    | Each special IPv4 range, in each of the four IPv6 forms that can contain it, gets the class of the address that it reaches. The URL policy refuses the IPv6 form when it refuses the IPv4 address.                                                                                                         |
| `concurrency`        | `maxConcurrent` limits the requests in flight. The test measures the highest count in the fetch stand-in, for different orders of events. The test also makes sure that the count reaches the limit, so serial code cannot pass.                                                                           |
| `evidence`           | For each check and for different kinds of site, the evidence string has no placeholder, no `undefined`, `null` or `NaN`, no status code alone and no `HTTP 0`. It names no fallback page as a real page. A check is `unmeasured` when the scanner did not send its request.                                |
| `score-monotonicity` | For a sequence of request budgets from high to low, the score, the tier and each profile do not go up. A partial scan never gives a better result than a complete scan.                                                                                                                                    |
| `equivalence`        | Differential cases for a rewrite that must keep the behavior. Each case compares the current code with the code that it replaced, or with a reference such as jsdom.                                                                                                                                       |
| `dom-scan-cost`      | The cost of the DOM scan grows in proportion to the page. Each case scans one page and a smaller page and compares the two costs.                                                                                                                                                                          |
| `dom-scan-results`   | The findings of the DOM scan for a corpus of documents are equal to the recorded findings in `test/fixtures/dom-scan-results.txt`: the element, the order, the data and the message.                                                                                                                       |
| `style-sheet-cost`   | The cost of a hostile external style sheet in `honeyguide --dom` grows in proportion to its size. The test loads each sheet at two sizes and compares the two durations.                                                                                                                                   |

### How a cost test measures

A cost test asserts no duration. It compares the CPU time of one input with the CPU time
of an input that is 32 times smaller. Linear work then costs 32 times more, and quadratic
work costs 1,024 times more, on each machine. The helpers are in `test/support/cost.ts`.

A timeout of the test runner cannot stop synchronous work. Thus each input is small
enough that a quadratic version of the code still finishes.

The measurement must include the work that the test is about. `HtmlDocument.parse` does
all its work at once. One earlier case measured only the reads after the parse. That case
passed, and it did not measure the parser.

## Validating a property test

A property test that cannot fail gives false confidence. For each property test, a
maintainer put the original defect back into the code and made sure that the test failed.
The table gives the result at the time of each check. The cost tests measured a duration
then.

| Test                 | Defect that was put back                              | Result          |
| -------------------- | ----------------------------------------------------- | --------------- |
| `regex-cost`         | `/Access denied \| .* used Cloudflare/`               | 711ms           |
| `regex-cost`         | `/(?:^\|\n)\s*#{1,6}\s.*\bapi\b/`                     | 13.6s           |
| `regex-cost`         | `/^\s*(?:```\|~~~)/m` fence count                     | 13.6s           |
| `regex-cost`         | `/\]\((https?:\/\/[^)\s]+)\)/g`                       | 1.5s            |
| `text-body-cost`     | the `](` regular expression that backtracks           | 26.9s           |
| `text-body-cost`     | the quadratic scan that replaced it                   | 1.1s            |
| `cost`               | `[...parent.children].filter().indexOf()`             | 11.9s           |
| `cost`               | the hidden-text test, run again for each child        | 6.5s            |
| `cost`               | the label index, built again for each node            | 22.3s           |
| `browser-parity`     | `<?xml …?>` given as text                             | 3 cases         |
| `browser-parity`     | a truncated tag given as text                         | 4 cases         |
| `browser-parity`     | an end tag without a name given as text               | 3 cases         |
| `browser-parity`     | nesting of an unclosed `<a>`                          | 2 cases         |
| `offsets`            | a tokenizer that searches a lower-case copy (removed) | `İ` everywhere  |
| `offsets`            | a URL scanner that searches a lower-case copy         | `İ` prefix      |
| `address-classes`    | the `::` and `::1` exception on the embedded bytes    | 2 IPv6 forms    |
| `concurrency`        | a gate that increments the count after an `await`     | peak 2 of 1     |
| `evidence`           | `llms-txt` that reports `HTTP 200`                    | 6 kinds of site |
| `evidence`           | `/cart` that gets credit on a catch-all page          | 1 kind of site  |
| `evidence`           | a user-agent probe that was not sent, graded as fail  | 1 budget        |
| `evidence`           | `parseJsonBody` that ignores `response.ok`            | 1 body          |
| `score-monotonicity` | unmeasured checks removed from the divisor            | 3 kinds of site |

Do this check for each new property test. If the test still passes with the defect in the
code, the test is wrong. The first version of `concurrency` passed with the defective
gate, because its sequence of events was 3 microtasks deep and the defect needed 20.

Vitest runs the TypeScript sources and the fixtures directly. The tests have no compiled
copy, so a property test cannot run on old output.

## Two rules for changes

### Write a differential test for a rewrite that keeps the behavior

Some changes must keep the behavior. The usual example replaces an algorithm with a
faster algorithm. For such a change, do these steps:

1. Keep the old implementation.
2. Assert that the old and the new implementation agree on a corpus that includes the
   difficult inputs.
3. Delete the old implementation only after the assertion passes.

`test/support/differential.ts` has the helper and the list of difficult characters. This
rule is mandatory for a change of algorithm. One rewrite of a quadratic tokenizer was
checked for speed only. The new tokenizer gave wrong tokens for each input that contained
`İ`.

A differential case is valid only when two conditions are true:

- One side or both sides call production code. Two copies in the test that agree with
  each other show nothing about `src/`.
- The case fails when a person changes the function that it protects. Make that change
  and look at the result. `assertSameBehaviour` refuses a pair in which the two sides are
  the same function, but it cannot find other forms of this fault.

`npm run test:mutation -- --base origin/main` runs that check on the changed code. It is
slow, so CI does not run it. Run it before a pull request that changes `src/`.
`fallow-mutation-verdicts.json` lists the code mutations that no practical input can detect.

### Examine the previous change first

A correction can add a defect, and a rewrite has more risk than the defect that it
removes. Before a reader examines new work for other faults, the reader examines the last
change and its differential tests.
