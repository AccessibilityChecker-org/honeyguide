# Contributing to Honeyguide

This project prefers evidence and precision to a large number of rules. A report of a
false positive is the most useful contribution.

## Principles

1. **Additive only.** A DOM rule must find a barrier that WCAG conformance tools do not
   find. If such a tool has a rule for the barrier, Honeyguide does not repeat it. If you
   are not sure, run the tool on a fixture that fails, and look at the result.
2. **Based on evidence.** A rule needs evidence of the behavior of agents: a paper, a
   vendor document, or an agent failure that a person can reproduce. An opinion is not
   evidence.
3. **Precision before reach.** A rule that reports false positives loses the trust of its
   users. If static analysis cannot be sure, report **needs-review** (return `undefined`),
   not a violation.
4. **One purpose for each rule.** A rule is small, has a clear name, and has its own
   tests.

## Adding a rule

One file holds all parts of a rule. The `defineRule` factory makes the rule from that
file:

1. Create `src/rules/<your-rule-id>.ts`. The id has no `honeyguide-` prefix. Use a rule
   that exists as a template, for example `src/rules/disclosure-missing-expanded.ts`.
   Give these values:
   - `id`, `agentImpact`, `selector`, and `matches` if the rule needs it.
   - `evaluate(node)`, which returns `true` (pass), `false` (violation) or `undefined`
     (needs review).
   - `rationale` (why the barrier stops an agent) and `remediation` (how to correct it).
   - `wcag` and `failureCode` if they apply, and `references`.
   - `evaluate` must work in a browser and in jsdom. Use attributes and structure, not
     `getComputedStyle`, because jsdom gives no real computed style. A signal that only a
     browser gives can cause needs-review, and never a violation.
2. Add the rule to `src/registry.ts`: import it, and add it to `rules`.
3. Add tests to `test/unit/rules.test.ts`. The minimum is one fixture with a violation
   and one fixture that passes. Add one fixture with the result incomplete if the rule
   uses needs-review. Use `{ only: '<rule-id>' }` to run one rule.
4. Run `npm run check` (types, lint, format, unused code, tests). Then run
   `npm run docs`, which generates `docs/rules/` again.
5. Open a PR. Describe the agent behavior that the rule is about, and give your evidence.

You write no separate metadata file and no doc page. The factory makes the axe rule, the
axe check and the metadata, and `npm run docs` generates the docs from them.

## Violation or needs-review

| Use a **violation** when                                                                                                    | Use **needs-review** when                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| The static DOM shows the full barrier. Examples: an inline `onclick` on a `<div>`, or a field with no `autocomplete` token. | The signal is real, but only CSS, JavaScript or the runtime can confirm it. Examples: behavior on hover only, or a drag action. |

## Commands

```bash
npm ci
npm run check     # typecheck, oxlint, oxfmt check, fallow, tests. Run this before you open a PR.
npm test          # Vitest, jsdom and the real axe-core
npm run test:properties  # the property tests alone; docs/testing.md says what they cover
npm run test:coverage    # the tests with a coverage report in coverage/
npm run build     # compile src/ to dist/
npm run docs      # generate docs/rules/ again from the registry
npm run docs:api  # generate docs/api/ again from the type declarations
npm run lint:fix  # correct what the linter can correct
npm run format    # apply oxfmt
npm run dead-code # fallow: unused files, exports and dependencies
```

The package and its development tools need Node 24 or later. `.nvmrc` selects Node 26.

### Git hooks

`npm ci` installs a pre-commit hook with [lefthook](https://lefthook.dev). The hook formats
the staged files with oxfmt and lints them with oxlint. If your npm config sets
`ignore-scripts`, npm does not run the install step. Then run `npx lefthook install` once.
To skip the hook for one commit, set `LEFTHOOK=0`.

### Pull request titles

Pull requests are squash-merged, so the title becomes the commit message on `main`. The
title must be a [Conventional Commit](https://www.conventionalcommits.org), for example
`fix: report a missing label on a search field`. A CI job checks the title with commitlint.
To check a title before you open the PR, run `echo "fix: your title" | npx commitlint`
(commitlint needs Node 22.12 or later).

### Validation tools

`tools/` holds the tools that check Honeyguide against real sites. They are not part of the
package. `npm run scan:corpus -- <sites.csv>` and `npm run validate -- [agent-output-dir]`
compile them to `build/tools/` first, so they run on every supported Node version.
[docs/validation.md](docs/validation.md) describes what they measure.

The site list in `test/fixtures/site-list/sites.json` has 30 real sites. `recordings/`
holds the HTTP responses of each site, and `expected.json` holds the score and the check
statuses of a scan of those responses. Three commands use them:

- `npm run replay:sites` scans the recorded responses and sends no request. It prints each
  score and each check status that is not equal to the saved result. `npm test` and a CI
  job run the same scan, so a pull request shows how a change to a check affects the 30
  sites. When each difference is right, save it with `npm run replay:sites -- --update`.
- `npm run scan:sites` scans the real sites, one site at a time, and prints the differences
  from the saved results. A real site changes, so compare each difference with the site.
  When a result is false, open an issue with the URL and the report from
  `validation/site-list/`.
- `npm run record:sites` records the responses again and saves the new results. Before it
  writes a file, it replaces the text, the paths, the cookies and the tokens of each
  response (`tools/site-sanitise.ts`). A recording thus holds no personal data. It prints
  each result of a recording that is not equal to the result of the real site.

The tests are TypeScript and run on the sources, so they test the code that the package
contains.

## Adding a readiness check

[docs/adding-a-check.md](docs/adding-a-check.md) gives each step with an example. In
short:

A readiness check is one folder, `src/readiness/checks/<id>/`, with three files: the
definition in `check.ts`, the guidance in `guidance.ts`, and the tests in `check.test.ts`.
Two lines in `src/readiness/checks/registry.ts` add the check to the scanner (the type
check fails without the guidance line). The core weights must sum to 75. A new core check thus
needs a lower weight on another core check. If your check needs a document that the
scanner does not fetch yet, add one line to `RESOURCE_PATHS` in `src/readiness/types.ts`.
Then update [docs/requests.md](docs/requests.md).

Code that sends a request uses `context.http`. Do not call `fetch` directly. Only that
client applies the URL policy, the size limits and the scan budget.

## Code style

The linter enforces most of these rules, and CI reports a fault before a person reads the
PR.

- TypeScript with `strict`. No `any`, and no change to the compiler flags in
  `tsconfig.json`.
- **Names are words.** `id-length` refuses an identifier shorter than two characters. `r`,
  `h` and `v` are not names. `response`, `headers` and `value` are.
- A function stays below the limits for complexity, nesting and parameters. If a function
  is above a limit, split it. An exemption needs a comment that gives the reason.
- One statement on each line. oxfmt decides the rest of the format.
- Validate at trust boundaries: assert on the input of a caller, and narrow remote data.
- A comment gives the reason (the agent behavior), not a description of the code.

[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) gives the layout and the reasons for it.

## Governance

The maintainers that the repo lists manage Honeyguide. A decision follows the evidence and
keeps the spec neutral. Propose a large change (a new rule category, or a change to the
severity model) as an issue first. See [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).

## Reporting a wrong result

A wrong result has the highest priority. The repo has an issue template for each kind:

- A DOM rule that reports a false positive, or that misses a barrier: give a minimal HTML
  fixture and the environment (browser or jsdom).
- A readiness check with a wrong status, score or guidance: give the URL and the JSON
  report.

A good report often becomes a new test case.

## Sign-off (DCO)

When you contribute, you certify the [Developer Certificate of Origin](https://developercertificate.org/):
you wrote the contribution, or you have the right to submit it under the MIT license. Add a
sign-off to your commits with `git commit -s` (`Signed-off-by: Your Name <you@example.com>`).
