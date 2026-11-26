# Honeyguide rules

8 rules. Each detects an **AI-agent** barrier that conformance tooling does not cover.

| Rule | Agent impact | Taxonomy | Related WCAG | What it checks |
|---|---|---|---|---|
| [`honeyguide-nonsemantic-control`](honeyguide-nonsemantic-control.md) | 🛑 blocker | F1 | 4.1.2 Name, Role, Value | Non-semantic control: a barrier that can stop an AI agent (F1). |
| [`honeyguide-ambiguous-control-name`](honeyguide-ambiguous-control-name.md) | 🟠 serious | F1 | 2.4.4 Link Purpose (informative) | Ambiguous control name: a barrier that can stop an AI agent (F1). |
| [`honeyguide-disclosure-missing-expanded`](honeyguide-disclosure-missing-expanded.md) | 🟡 moderate | none | 4.1.2 Name, Role, Value (informative) | Disclosure missing aria-expanded: a barrier that can stop an AI agent. |
| [`honeyguide-input-missing-autocomplete`](honeyguide-input-missing-autocomplete.md) | 🟠 serious | F3 | 1.3.5 Identify Input Purpose | Checkout input missing autocomplete: a barrier that can stop an AI agent (F3). |
| [`honeyguide-canvas-no-fallback`](honeyguide-canvas-no-fallback.md) | 🟡 moderate | F6 | 1.1.1 Non-text Content (informative) | Canvas without agent fallback: a barrier that can stop an AI agent (F6). |
| [`honeyguide-pointer-only-interaction`](honeyguide-pointer-only-interaction.md) | 🟡 moderate | F4 | 2.1.1 Keyboard / 2.5.7 Dragging Movements (informative) | Pointer-only interaction (experimental): a barrier that can stop an AI agent (F4). |
| [`honeyguide-agent-blocking-captcha`](honeyguide-agent-blocking-captcha.md) | 🟠 serious | F7 | none | Agent-blocking CAPTCHA: a barrier that can stop an AI agent (F7). |
| [`honeyguide-client-rendered-shell`](honeyguide-client-rendered-shell.md) | 🟠 serious | none | none | Client-rendered shell (invisible to non-JS agents): a barrier that can stop an AI agent. |

Impact legend: 🛑 blocker · 🟠 serious · 🟡 moderate · 🔵 advisory (see [SPEC.md](../../SPEC.md#agent-impact-model)).
