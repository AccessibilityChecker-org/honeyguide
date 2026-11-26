# Honeyguide Roadmap

Honeyguide's ambition: become the shared standard for agent-accessibility testing. That
means earning trust through precision, evidence, and neutral governance, not shipping the
most rules fastest.

## Shipped in 1.0

- [x] A DOM rule engine of its own (`scanDom`), and an optional axe-core adapter (`configure` / `run`)
- [x] Agent-impact severity model, distinct from WCAG conformance
- [x] 8 original, additive rules (DOM-level agent barriers)
- [x] Real axe + jsdom test suite; docs generated from the registry
- [x] SPEC.md draft defining the rules normatively
- [x] The CLI: `npx honeyguide <url>` gives a text report, or a JSON report with `--json`

## Next

- [ ] Expand fixtures per rule (edge cases, framework output: React/Vue/Svelte, Shopify/Woo)
- [ ] Precision audit: run against a corpus of real sites; measure false-positive rate per rule
- [ ] Real-browser conformance suite (Playwright) alongside jsdom
- [ ] Candidate new rules (evidence-gated): custom `role=listbox`/`combobox` operability,
      focus-trap / no-escape modals, iframe interaction without title, infinite-scroll with
      no paginated fallback, shadow-DOM labeling gaps
- [x] oxlint, oxfmt and TypeScript type checks, run together by `npm run check`
- [x] API reference in `docs/api/`, generated from the TSDoc comments
- [ ] A hosted site for the API reference

## Later

- [ ] SARIF and HTML output for the CLI
- [ ] CI reporters (GitHub annotations, SARIF for code scanning)
- [x] `honeyguide/readiness`: the companion infrastructure checker (shipped in 1.0): passive
      checks for `/.well-known/ucp` (Universal Commerce Protocol), Web Bot Auth key directory,
      `llms.txt`, robots AI-bot policy, MCP server card, Schema.org Product/Offer; opt-in
      Shopify MCP probe. Next: x402 402-probe, Content-Signals scoring, SSR-vs-CSR, a rendered
      (browser) fetch mode so SPA product pages surface their JSON-LD.
- [ ] Framework integrations (jest-axe-style matcher, Cypress/Playwright helpers)

## The long goal: a standard

- [ ] Stable rule ids and severity model with a documented deprecation policy
- [ ] Formal conformance suite any engine can run to claim "Honeyguide vX compatible"
- [ ] Governance doc + more than one maintaining org
- [ ] Alignment/liaison with WAI and the WCAG3 discussion on automation/agents

## Explicit non-goals

- Honeyguide will not re-implement axe-core's WCAG rules.
- Honeyguide will not become a full agent-automation framework; it tests pages, it doesn't drive
  purchases.
- Honeyguide will not inflate violation counts to look thorough. Needs-review stays needs-review.

## How rules graduate

A proposed rule moves from idea → issue (with evidence) → implementation with fixtures →
precision review on real sites → inclusion. A rule may be demoted to needs-review, or
removed, if it proves noisy in the field. Removing/renaming a rule id is a major version bump.
