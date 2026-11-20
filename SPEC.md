# The Honeyguide Agent-Accessibility Specification

**Status:** Draft · **Version:** 1.0 · **Editors:** the Honeyguide maintainers

Honeyguide defines a set of machine-testable rules for **agent accessibility**: whether an
autonomous software agent (an AI "browser agent" such as those that navigate and
transact on a user's behalf) can perceive and operate a web page.

This document is the normative definition of the rules. The [reference
implementation](./src) is a **standalone engine** (the rule engine uses one of the six
runtime dependencies of the package, `dom-accessibility-api`, for accessible names), plus an
optional [axe-core](https://github.com/dequelabs/axe-core) adapter for teams already
running axe. The rules are engine-independent: any engine may implement this spec.

---

## 1. Scope and non-goals

Honeyguide covers barriers that specifically impede **autonomous agents** operating a page's
DOM. It deliberately does **not** re-define WCAG or duplicate axe-core: if axe-core
already detects an issue (e.g. a button with no accessible name), Honeyguide does not restate
it. Honeyguide only adds rules for barriers that are **agent-specific or agent-critical** and
not covered by conformance tooling today.

Out of scope for the rule engine: network- and infrastructure-level agent readiness
(robots.txt AI directives, `llms.txt`, Schema.org completeness, bot-management posture).
Those are not DOM rules. The readiness audit of the package (`honeyguide/readiness`,
[docs/readiness.md](./docs/readiness.md)) covers them.

## 2. Why agent accessibility is distinct from WCAG

Modern browser agents plan their actions primarily from the **accessibility tree**: the
same structured representation assistive technologies use: falling back to screenshots
(vision) only when the tree is insufficient. This produces a large overlap with
disability accessibility (semantic roles, names, labels all help both) **and** a set of
genuine divergences:

- Agents behave like _sighted mouse users_, not screen-reader users: they rarely use
  keyboard shortcuts or drag-and-drop, and they poll DOM state rather than listen for
  live-region announcements.
- Agents are stopped by things WCAG never addresses: client-side-only rendering,
  canvas-only UI, missing form-fill affordances (autocomplete tokens), and hover-gated
  interaction.

Honeyguide measures **operability by an agent**, which is why it uses its own severity axis
(below) rather than WCAG conformance levels.

## 3. Agent-impact model

Every rule declares an `agentImpact`, distinct from axe-core's `impact`:

| Level        | Meaning                                                       |
| ------------ | ------------------------------------------------------------- |
| **blocker**  | An agent cannot complete the task at this element.            |
| **serious**  | The agent will very likely fail or take a wrong action here.  |
| **moderate** | The agent can often recover, but at higher cost / error rate. |
| **advisory** | Best-practice signal; unlikely to block on its own.           |

Rules map onto axe-core's `impact` (blocker→critical, serious→serious, moderate→moderate,
advisory→minor) so results render in existing axe tooling, but `agentImpact` is the
primary axis for prioritization.

## 4. Result types

Each finding is one of:

- **violation**: the barrier is present and statically certain.
- **needs review** (axe "incomplete"): a strong signal exists but static analysis cannot
  confirm it (e.g. hover-only behavior lives in CSS/JS). Honeyguide reports these honestly as
  needs-review rather than guessing, to keep precision high.

A rule that throws on a node does not stop the scan, and gives no finding for that node.
`results.errors` has one entry with the `ruleId`, the `target` and the `errorName`. A rule
whose selector or `matches` throws gets one entry with `target: null`. A rule that threw on
all of its candidates is in `errors` only, not in `inapplicable`, because `inapplicable` says
that a rule found no candidates. An empty `errors` list means that no rule threw. `enrich()`
reads and validates the `errors` of its input, and gives `errors: []` for axe results. An
entry with no `errorName`, or an empty one, gets the name `Error`, as in the results of the
engine.

## 5. Rules (v1)

The normative per-rule definitions live in [`docs/rules/`](./docs/rules/README.md) and are
generated from the reference implementation so they can never drift from the code. Each
rule specifies: id, agent-impact, related WCAG success criterion (if any), the failure it
detects, the rationale, and the remediation.

The v1 rule set (8 rules):

1. `honeyguide-nonsemantic-control`: a non-semantic element wired as a control, invisible as
   an action in the accessibility tree.
2. `honeyguide-ambiguous-control-name`: a control whose name is meaningless out of context
   (violation) or context-dependent (needs review), so an agent cannot disambiguate it.
3. `honeyguide-disclosure-missing-expanded`: a popup/disclosure trigger with no
   `aria-expanded`. Narrowly additive: ARIA marks aria-expanded optional, so no
   conformance rule flags its absence (unlike aria-checked/selected, which axe covers).
4. `honeyguide-input-missing-autocomplete`: a checkout/identity field with no autocomplete
   token for agents to fill (high-confidence fields fail; broader matches need review).
5. `honeyguide-canvas-no-fallback`: a meaningful canvas with no DOM/ARIA fallback (needs
   review; decorative canvases pass).
6. `honeyguide-pointer-only-interaction`: interaction gated on hover or drag with no
   click/keyboard path (needs review; experimental).
7. `honeyguide-agent-blocking-captcha`: a CAPTCHA/bot-challenge widget on the task path;
   agents are hard-blocked. No WCAG equivalent.
8. `honeyguide-client-rendered-shell`: an empty SPA shell invisible to non-JS agents (needs
   review).

> **A rule cut by real-world validation:** an earlier `honeyguide-duplicate-accessible-name`
> rule was removed in v0.1 after the [validation loop](./docs/validation.md) showed it
> firing hundreds of times per real e-commerce page: same-named controls ("Add to cart")
> are the norm, not an anomaly. Precision over reach: a rule that cannot survive real pages
> does not ship.

## 6. Relationship to the Honeyguide failure taxonomy

Several rules cross-reference a broader taxonomy (F1–F10) used in agent-checkout research
(e.g. F1 = non-semantic control, F3 = unlabeled/unfillable form field, F4 =
hover/drag-only interaction, F6 = canvas/image-only content). The taxonomy is the research
lens; the rules are the enforceable subset that is statically detectable in the DOM.

## 7. Versioning

The spec is versioned independently of the implementation. Adding a rule, or changing a
rule from needs-review to violation, is a **minor** spec change. Removing or renaming a
rule id is a **major** change. See [ROADMAP](./ROADMAP.md) for the process.

## 8. Conformance

An implementation conforms to Honeyguide vX.Y if, for every rule at that version, it produces
the specified result type on the rule's documented pass/fail fixtures. The reference test
suite ([`test/`](./test)) is the conformance suite for the reference implementation.
