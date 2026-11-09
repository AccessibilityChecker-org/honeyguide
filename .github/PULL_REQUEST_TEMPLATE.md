## What & why

Brief description. If adding/changing a rule, state the agent behavior it addresses.

## Checklist

- [ ] Rule is **additive** (axe-core doesn't already cover it)
- [ ] `evaluate` works in both browser and jsdom (no hard dependence on computed style for violations)
- [ ] Added violating + passing (+ incomplete, if applicable) fixtures in `test/`
- [ ] The PR title is a Conventional Commit (`feat: …`, `fix: …`)
- [ ] `npm run check` passes
- [ ] `npm run docs` run and `docs/` committed
- [ ] Evidence/reference cited for any new rule
