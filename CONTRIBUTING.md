# Contributing to Honeyguide

What this project wants from contributions: evidence and precision over volume. False
positive reports are the most valuable thing you can file.

## Principles

1. **Additive only.** A DOM rule must catch something WCAG conformance tools don't already
   catch. If an existing tool has a rule for it, we don't restate it. When in doubt, run
   one on a failing fixture and check.
2. **Evidence-based.** A rule should be grounded in how agents actually behave (cite a paper,
   a vendor doc, or a reproducible agent failure). "Feels wrong" is not a rule.
3. **Precision over reach.** A rule that fires false positives erodes trust fast. If static
   analysis can't be certain, report **needs-review** (return `undefined`), not a violation.
4. **One purpose per rule.** Small, well-named, independently testable.

## Adding a rule (the whole flow)

Everything for a rule lives in one file, authored through the `defineRule` factory:

1. Create `src/rules/<your-rule-id>.ts` (id without the `honeyguide-` prefix). Use an existing
   rule (e.g. `src/rules/disclosure-missing-expanded.ts`) as a template. Provide:
   - `id`, `agentImpact`, `selector`, optional `matches`
   - `evaluate(node)` returning `true` (pass) / `false` (violation) / `undefined` (needs review)
   - `rationale` (why it blocks an agent) and `remediation` (how to fix)
   - `wcag` cross-ref and `failureCode` if applicable, plus `references`
   - Keep `evaluate` working in **both** a browser and jsdom: rely on attributes/structure,
     not `getComputedStyle` (jsdom stubs it). Use the browser-only signal for _needs-review_,
     never for a hard violation.
2. Register it in `src/registry.ts` (import + add to `rules`).
3. Add tests in `test/unit/rules.test.ts`: at minimum one **violating**, one **passing**, and
   (if the rule uses needs-review) one **incomplete** fixture. Isolate with `{ only: '<rule-id>' }`.
4. Run `npm run check` (types, lint, format, unused code, tests) and `npm run docs`
   (regenerates `docs/rules/`).
5. Open a PR describing the agent behavior it addresses and your evidence.

That's it, no separate metadata file, no doc to hand-write. The factory produces the axe
rule, the axe check, the extended metadata, and the docs are generated from it.

## Deciding violation vs. needs-review

| Use a **violation** when…                                                                                          | Use **needs-review** when…                                                                                     |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| The barrier is fully visible in the static DOM (e.g. inline `onclick` on a `<div>`, missing `autocomplete` token). | The signal is real but the confirmation lives in CSS/JS/runtime (e.g. hover-only behavior, drag alternatives). |

## Running things

```bash
npm ci
npm run check     # typecheck, oxlint, oxfmt check, fallow, tests. Run this before opening a PR.
npm test          # Vitest + jsdom + real axe-core
npm run test:properties  # the class-of-defect property tests alone; what they cover is in docs/testing.md
npm run test:coverage    # the tests with a coverage report in coverage/
npm run build     # compile src/ to dist/
npm run docs      # regenerate docs/rules/ from the registry
npm run lint:fix  # fix what the linter can fix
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

Tests are TypeScript and run against the real sources, so they exercise what ships.

## Adding a readiness check

One entry in the matching `src/readiness/checks/*.ts` file, plus a `GUIDANCE` entry in
`src/readiness/guidance.ts` (a test fails without one), plus a test. Core weights must sum
to 75, so a new core check means rebalancing an existing one, deliberately. If your check
needs a document that is not fetched yet, add one line to `RESOURCE_PATHS` in
`src/readiness/types.ts` and update the README's "What the scanner sends to your site".

Anything that makes a request uses `context.http`. Do not call `fetch` directly: that
client is what applies the URL policy, the size caps and the scan budget.

## Code style

The linter enforces most of this, so CI will tell you before a reviewer does.

- TypeScript, `strict`, no `any`, no opt-outs from the compiler flags in `tsconfig.json`.
- **Names are words.** `id-length` bans identifiers shorter than two characters. `r`, `h`
  and `v` are not names; `response`, `headers` and `value` are.
- Functions stay under the complexity, nesting and parameter budgets. If one does not, it
  usually wants splitting rather than an exemption. An exemption needs a comment saying why.
- One statement per line. oxfmt decides the rest; do not argue with it.
- Validate at trust boundaries: assert on caller input, narrow on remote data.
- Comment the _why_ (the agent-behavior reasoning), not the _what_.

The layout and the reasoning behind it: [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

## Governance

Honeyguide is stewarded by the maintainers listed in the repo. Decisions favor evidence and the
long-term neutrality of the spec. Substantial changes (new rule categories, severity-model
changes) are proposed as issues first. See [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).

## Reporting a false positive

False positives are P1 bugs. Open an issue with a minimal HTML fixture and the environment
(browser or jsdom). A good false-positive report often becomes a new test case.

## Adding a readiness check (the site-level audit)

Readiness checks live in `src/readiness/checks/<category>.js`: one file per category
(discovery, content, security, machine-content, protocols, commerce). Each check is a
plain object:

```js
{
  id: 'my-check', name: 'Human-readable name', category: 'discovery',
  bucket: 'core' | 'extended',   // core weights must sum to 75: a test enforces it
  weight: 3,
  remediation: 'What to do about it, copy-pastable into a ticket.',
  run: (ctx) => ({ status: 'pass' | 'partial' | 'fail' | 'na', evidence: 'what was observed' }),
}
```

1. If your check needs a new document fetched, add one line to the `RESOURCES` map in
   `src/readiness/context.js` (it becomes `ctx.<key>`), and add the URL to the README's
   "What the scanner sends to your site" list.
2. `extended` checks that don't apply to every site must return `na` with evidence saying
   what wasn't detected: inapplicable checks never penalize.
3. Add fixtures to `test/readiness.test.js` (the mock-fetch routes make this fully
   offline) covering at least pass and fail, plus `na` if applicable.
4. Emerging signals (never-required standards adoption) are one entry in
   `src/readiness/emerging.js`.
5. `npm test`: the registry-integrity test will catch weight-sum and id mistakes.

The bar for a new check is the same as for DOM rules: evidence that it reflects real
agent behavior, not vibes. Say in the PR what an agent actually does differently when the
check fails.

## Sign-off (DCO)

By contributing, you certify the [Developer Certificate of Origin](https://developercertificate.org/):
that you wrote the contribution or have the right to submit it under the MIT license. Add a
sign-off to your commits with `git commit -s` (`Signed-off-by: Your Name <you@example.com>`).
