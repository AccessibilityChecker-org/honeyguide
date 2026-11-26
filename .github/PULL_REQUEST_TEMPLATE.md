## What and why

Say what the change does. For a rule or a check, name the agent behavior.

## Checklist for all changes

- [ ] `npm run check` passes

## Checklist for a DOM rule

- [ ] axe-core has no rule for the barrier
- [ ] `evaluate` works in a browser and in jsdom, and a violation does not need a computed style
- [ ] A fixture that fails, a fixture that passes, and a needs-review fixture if the rule uses it
- [ ] `npm run docs` ran, and the change to `docs/` is in the commit
- [ ] The evidence or the reference for a new rule

## Checklist for a readiness check

See the checklist in [docs/adding-a-check.md](https://github.com/AccessibilityChecker-org/honeyguide/blob/main/docs/adding-a-check.md#checklist-for-the-pull-request).
