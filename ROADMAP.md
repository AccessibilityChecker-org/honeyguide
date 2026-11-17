# Honeyguide Roadmap

The goal is a shared standard for agent-accessibility tests. The project adds a rule only
with evidence, and keeps the governance neutral.

## In 1.0

- [x] A DOM rule engine of its own (`scanDom`), and an optional axe-core adapter
      (`configure` and `run`)
- [x] A severity model for the impact on agents, separate from WCAG conformance
- [x] 8 rules for agent barriers in the DOM, in addition to the WCAG rules of axe-core
- [x] A test suite with axe-core and jsdom. It compares the jsdom findings with findings
      that Chrome recorded (`npm run record:browser-findings`).
- [x] Rule docs that the scripts generate from the registry
- [x] `SPEC.md` (draft) defines the rule model, and `docs/rules/` defines each rule
- [x] The readiness audit (`honeyguide/readiness`): 37 checks, emerging signals (for
      example Web Bot Auth, Content Signals, UCP and x402), and the opt-in `--probe` suite
      for a live MCP server
- [x] The CLI: `npx honeyguide <url>` gives a text, JSON, Markdown or SARIF report, and has
      the commands `explain` and `verify`
- [x] A corpus scan of store homepages and a deep corpus of checkout runs
      ([docs/validation.md](./docs/validation.md))
- [x] oxlint, oxfmt and TypeScript type checks, run together by `npm run check`
- [x] An API reference in `docs/api/`, generated from the TSDoc comments

## Next

- [ ] More fixtures for each rule: edge cases, and the output of React, Vue, Svelte,
      Shopify and WooCommerce
- [ ] A precision number for each rule: a person labels each finding of a corpus as correct
      or incorrect
- [ ] Agent runs that record the element where the agent stops
- [ ] The rule fixtures in a real browser (Playwright) in CI, next to jsdom
- [ ] Candidate rules, each one with evidence first:
  - a custom `role=listbox` or `role=combobox` that an agent cannot operate
  - a modal that traps the focus and has no exit
  - an iframe with interaction and no title
  - infinite scroll with no page links
  - labels that are missing in the shadow DOM
- [ ] A hosted site for the API reference

## Later

- [ ] HTML output for the CLI
- [ ] GitHub annotations for CI
- [ ] An x402 probe that reads an HTTP 402 answer
- [ ] A rendered (browser) fetch mode, so that the product pages of a single-page app show
      their JSON-LD
- [ ] Framework integrations: a matcher in the style of `jest-axe`, and helpers for Cypress
      and Playwright

## The long goal: a standard

- [ ] Stable rule ids and a stable severity model, with a documented deprecation policy
- [ ] A formal conformance suite that any engine can run to claim "Honeyguide vX
      compatible"
- [ ] A governance document, and more than one organization that maintains the project
- [ ] Alignment with WAI and the WCAG 3 discussion of automation and agents

## Non-goals

- Honeyguide will not implement the WCAG rules of axe-core again.
- Honeyguide will not become a framework for agent automation. It tests pages, and it does
  not buy products.
- Honeyguide will not increase violation counts to look thorough. A needs-review result
  stays needs-review.

## How a rule becomes part of Honeyguide

1. A person opens an issue with evidence of the agent failure.
2. A contributor implements the rule with fixtures.
3. The maintainers scan real sites with the rule and examine its findings.
4. The maintainers add the rule to a release.

The maintainers can change a rule to needs-review, or remove it, when it gives too many
false findings on real sites. To remove or rename a rule id is a major change of the spec
([SPEC.md](./SPEC.md), section 7).
