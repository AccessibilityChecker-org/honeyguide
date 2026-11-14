# Validating Honeyguide against real AI agents

Most accessibility rules are asserted. Honeyguide's are **validated against what autonomous
agents actually do** on live sites. This is the project's core credibility claim, and the
methodology is open.

## The loop

```
     ┌───────────────────────────────────────────────────────────┐
     │  1. A real browser agent attempts a purchase on a live site │
     │     → records its OUTCOME (did it reach checkout?) and       │
     │       captures a DOM snapshot of each page it saw            │
     └───────────────────────────────────────────────────────────┘
                              │  (shared files on disk)
                              ▼
     ┌───────────────────────────────────────────────────────────┐
     │  2. Honeyguide scans each captured DOM statically                │
     └───────────────────────────────────────────────────────────┘
                              │
                              ▼
     ┌───────────────────────────────────────────────────────────┐
     │  3. Correlate: did Honeyguide predict the barrier the agent hit? │
     │     • confirmed → Honeyguide's rule predicts a real agent failure │
     │     • gap       → agent hit it, Honeyguide missed → new/broader   │
     │     • false-positive watch → Honeyguide flagged, agent succeeded  │
     └───────────────────────────────────────────────────────────┘
                              │
                              ▼
     ┌───────────────────────────────────────────────────────────┐
     │  4. Add/tune rules from the gaps, re-run, repeat            │
     └───────────────────────────────────────────────────────────┘
```

Run it: `npm run validate -- [path-to-agent-output]`. It writes `validation/validation.md`.

## The one rule that keeps this honest

Findings are **split by source**. Barriers axe-core already detects are _not_ counted
against Honeyguide. Honeyguide deliberately never duplicates axe, so it is judged **only on
agent-specific barriers**. Conflating the two would either flatter Honeyguide (claiming axe's
catches) or unfairly penalize it (marking axe's territory as a "gap").

## First run (illustrative)

On the initial captured corpus, when judged on agent-specific barriers only, Honeyguide
independently confirmed the agent's non-semantic-control (F1) findings with **zero gaps in
its own scope**. An apparent "F2 gap" turned out to be axe-core's `aria-required-children`
firing on marketing carousels (axe's job, not Honeyguide's), which the source-split correctly
excludes. The most valuable early output was methodological: **behavioral ground truth (where
the agent actually stalled) is a stronger signal than a scanner's incidental findings**, and
future agent runs should record the specific element at the stall point to sharpen the loop.

## Precision at scale (corpus scan)

Beyond the per-agent loop, Honeyguide is run across a **corpus of real store homepages**
(`npm run scan:corpus -- <sites.csv>`) to catch rules that misfire at scale before they
ever reach a user. On a first 108-store corpus (85 fetched; 23 blocked the fetch-agent: consistent with the ~30% fetch-discrimination seen in agent-readiness data), after cutting
`duplicate-accessible-name` **no rule showed runaway per-store counts.** Prevalence (share
of stores with ≥1 finding), homepages only:

| Rule                                                                    | % of stores | avg findings / firing store |
| ----------------------------------------------------------------------- | ----------- | --------------------------- |
| `honeyguide-ambiguous-control-name`                                     | 53%         | 4                           |
| `honeyguide-input-missing-autocomplete`                                 | 40%         | 2                           |
| `honeyguide-disclosure-missing-expanded`                                | 22%         | 3                           |
| `honeyguide-nonsemantic-control`                                        | 13%         | 7                           |
| `honeyguide-client-rendered-shell`                                      | 6%          | 1                           |
| `honeyguide-agent-blocking-captcha`                                     | 1%          | 1                           |
| `honeyguide-canvas-no-fallback` / `honeyguide-pointer-only-interaction` | 0%          | .                           |

Two takeaways, and one thing this table does **not** show.

1. No rule fires at runaway volume. That is what caught the rule we cut, which fired
   1,000+ times per page.
2. `canvas`, `pointer-only` and `captcha` barely fire on **homepages**: they live on
   **product and checkout** pages, so the next pass had to render and scan deeper.

**What prevalence is not.** These are firing rates, not precision. Precision is
TP / (TP + FP), and computing it needs every finding labelled correct or incorrect
against observed agent behaviour. That labelling has not been done across this corpus, so
nothing here establishes an accuracy figure. Low prevalence is evidence against a rule
being _noisy_; it is not evidence that the findings are _right_.

## Deep corpus (108 stores, home → payment)

A second pass ran the checkout-agent across **108 stores capturing rendered DOMs at every
stage** (324 snapshots: home, product, cart, checkout, payment) with real behavioral
outcomes (10 reached payment; 65 stalled at add-to-cart; 3 explicitly blocked by an
accessibility barrier). Validating Honeyguide against this deep corpus:

- **Coverage, stated precisely:** of the runs where the agent harness recorded an
  agent-specific barrier code, there were **7**, and Honeyguide flagged a matching rule in
  all 7. That is 7/7 of a subset, not coverage across the 108-site corpus: the other runs
  recorded no agent-specific code, and we did not independently label whether a barrier
  was present and missed in them. So this says Honeyguide agreed with the harness wherever
  the harness spoke; it does not bound what either of them missed. The deeper pass also
  finally exercises rules the homepage pass could not: `agent-blocking-captcha` fires on
  ~10% of stores (home, product, cart) and `client-rendered-shell` on ~12%.
- **A precision refinement, from data:** `input-missing-autocomplete` was firing ~40× on
  _homepages_ (newsletter/search email fields) but ~never on real _payment_ forms (which
  mostly have autocomplete). It now only **hard-fails inside a real multi-field checkout/
  address form**; a lone identity field is needs-review. The false "serious" homepage
  findings became honest needs-review.
- **A second precision fix, from violation analysis:** separating hard _violations_ from
  _needs-review_ showed `disclosure-missing-expanded` producing **517 "serious" violations
  (~11/store)**, and firing **181× on stores the agent completed successfully.** If a flow
  finishes despite them, they degrade rather than block, and `aria-expanded` is ARIA-optional, so the rule was **downgraded to needs-review / moderate.** Honeyguide's remaining hard
  violations are now concentrated on genuinely-broken controls (ambiguous names, div-buttons,
  CAPTCHAs, tokenless checkout forms) across a minority of stores.
- **Rare-but-kept:** `canvas-no-fallback` and `pointer-only-interaction` fired ~0 times
  across 108 e-commerce stores. They stay in v1 (valid for general web: canvas apps, drag
  UIs, and harmless, no false positives), documented as rare on commerce.

## Why this matters

An agent-accessibility rule set that isn't checked against real agents is just opinion.
This loop turns Honeyguide's rules into falsifiable predictions and gives every proposed rule a
concrete bar to clear: _show the agent actually fails where you say it will._
