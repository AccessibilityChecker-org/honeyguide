# Validating Honeyguide against real AI agents

The maintainers compare each DOM rule with the behavior of autonomous agents on live
sites. This document describes the method and the results.

## The loop

1. A real browser agent tries to buy a product on a live site. The agent harness records
   the outcome (the stage that the agent reached) and saves a DOM snapshot of each page.
2. Honeyguide scans each saved DOM snapshot.
3. A tool compares the two results for each run, and puts each run in one of three groups:
   - Confirmed: the agent failed, and a Honeyguide rule reported the barrier.
   - Gap: the agent failed, and no Honeyguide rule reported the barrier. A gap is a reason
     for a new rule or a wider rule.
   - Possible false positive: a Honeyguide rule reported a barrier, and the agent
     completed the task.
4. The maintainers add or change rules for the gaps, and run the loop again.

Run the comparison with `npm run validate -- [path-to-agent-output]`. The command writes
`validation/validation.md`.

## Findings are split by source

The comparison counts a barrier against Honeyguide only when the barrier is specific to
agents. A barrier that axe-core detects is not in the count, because Honeyguide has no
rule for a barrier that axe-core detects.

Without this split, the result is wrong in one of two directions. Honeyguide gets credit
for a finding of axe-core, or a finding of axe-core counts as a gap of Honeyguide.

## First run

On the first corpus, for agent-specific barriers, Honeyguide confirmed each non-semantic
control (F1) that the agent reported, and the comparison showed no gap.

One result looked like a gap in F2. The cause was the axe-core rule
`aria-required-children` on marketing carousels. The split by source removed it from the
count.

The first run also showed that the stage where the agent stopped is better evidence than
the findings of a scanner. Later agent runs must record the element at that stage.

## Corpus scan of homepages

`npm run scan:corpus -- <sites.csv>` scans the homepage of each store in a list. Its
purpose is to find a rule that reports too many findings before a user sees that rule.

The first corpus had 108 stores. The scan fetched 85 homepages, and 23 stores blocked the
fetch. The maintainers removed the rule `duplicate-accessible-name`, which reported more
than 1,000 findings on one page. After the removal, no rule reported an extreme count for
one store.

The table gives the share of stores with one finding or more, for homepages only:

| Rule                                                                      | % of stores | Average findings per store with a finding |
| ------------------------------------------------------------------------- | ----------- | ----------------------------------------- |
| `honeyguide-ambiguous-control-name`                                       | 53%         | 4                                         |
| `honeyguide-input-missing-autocomplete`                                   | 40%         | 2                                         |
| `honeyguide-disclosure-missing-expanded`                                  | 22%         | 3                                         |
| `honeyguide-nonsemantic-control`                                          | 13%         | 7                                         |
| `honeyguide-client-rendered-shell`                                        | 6%          | 1                                         |
| `honeyguide-agent-blocking-captcha`                                       | 1%          | 1                                         |
| `honeyguide-canvas-no-fallback` and `honeyguide-pointer-only-interaction` | 0%          | none                                      |

The table shows two things:

1. No rule reports an extreme count for one store. The removed rule had such a count.
2. The canvas, pointer and CAPTCHA rules report almost nothing on homepages. Their
   barriers are on product pages and checkout pages, so the next scan had to go deeper.

The table does not show precision. Precision is the number of correct findings divided by
the number of all findings. To calculate it, a person must label each finding as correct
or incorrect against the behavior of an agent. Nobody labelled the findings of this
corpus, so this document gives no accuracy number. A low share shows that a rule is not
noisy. It does not show that the findings are correct.

## Deep corpus: 108 stores, from the homepage to the payment page

In a second pass, the checkout agent ran on 108 stores. The agent harness saved the
rendered DOM at each stage: home, product, cart, checkout and payment. That gave 324
snapshots with the outcome of each run. The agent reached the payment page on 10 stores
and stopped at "add to cart" on 65 stores. An accessibility barrier blocked the agent on
3 stores.

The comparison with this corpus gave these results:

- **Agreement with the agent harness.** The agent harness recorded an agent-specific
  barrier code in 7 runs. Honeyguide reported a matching rule in each of the 7 runs. This
  number applies to those 7 runs only. The other runs have no agent-specific code, and
  nobody labelled them for a barrier that both tools missed.
- **Rules that the homepage scan could not test.** `agent-blocking-captcha` reports a
  finding on approximately 10% of the stores (home, product and cart pages), and
  `client-rendered-shell` on approximately 12%.
- **`input-missing-autocomplete` changed.** The rule reported a finding approximately 40
  times on homepages (e-mail fields for a newsletter or a search) and almost never on
  payment forms, which usually have `autocomplete`. Now the rule reports a violation only in a
  checkout form or an address form with more than one field. One identity field alone
  gives needs-review.
- **`disclosure-missing-expanded` changed.** The rule reported 517 violations with the
  impact serious, approximately 11 for each store. It reported 181 of them on stores
  where the agent completed the task. A barrier that does not stop the task makes the
  task harder and does not block it. ARIA also makes `aria-expanded` optional. The rule
  now gives needs-review with the impact moderate.
- **Violations that stay.** The violations that Honeyguide still reports are controls
  with an ambiguous name, `<div>` elements used as buttons, CAPTCHAs, and checkout forms
  without `autocomplete` tokens. A minority of the stores has them.
- **Two rules with almost no findings.** `canvas-no-fallback` and
  `pointer-only-interaction` reported almost nothing on the 108 stores. They stay in
  version 1, because canvas apps and drag interfaces exist outside e-commerce. They gave
  no false positive in this corpus.

## What this gives a new rule

Each rule is a prediction that a test can prove wrong: an agent fails at the element
that the rule reports. A proposal for a new rule must show that failure with a real
agent.
