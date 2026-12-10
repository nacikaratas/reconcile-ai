# ADR 0001: A cascade of tiers that are allowed to abstain, not one scoring model

- Status: accepted
- Date: 2026-12-10

## Context

Reconciliation mixes very different evidence: a shared invoice number is nearly proof, an equal amount a few days apart
is a strong hint, a similar narrative is weak, an embedding neighbour is weaker, and an LLM opinion is advisory. The
two obvious designs are (a) one score from a weighted blend of everything (or a trained model) with a single
threshold, or (b) an ordered cascade where each tier has its own rule.

A blended score has a hard-to-explain failure mode: a perfect text match with a wrong amount can outrank a correct
pair that only has an equal amount, and one threshold cannot express "only auto-match when the evidence is
independent". It also needs labelled data we do not have.

## Decision

Run a **cascade**: `exact reference → amount + date window → fuzzy text → split (1-N / N-1) → embedding → LLM referee`.

- Each tier claims its matches and removes those lines from the pool, so later (weaker) tiers only see what is left.
- Each tier **may abstain**. `unique_pairs` takes a pair only when neither line has any other candidate;
  `select_confident` takes the best pair only when it beats every rival of *either* line by a margin. Three
  identical monthly subscriptions therefore stay open for the next tier instead of being paired arbitrarily.
- Confidence is per tier and honest about what it knows: an amount+date match with zero textual corroboration tops out
  at 0.80, below the 0.85 auto-accept line, so it goes to a human.
- All thresholds live in one frozen `Policy` dataclass.

## Consequences

- Precision first: on the synthetic benchmark auto-matches were 85/85 correct; the price is recall of auto-matches
  (75.9 %), with the rest queued. A reviewer's time is cheaper than a wrong posting.
- Behaviour is explainable per match: every group stores the tier and a rationale string.
- Adding a tier is local (one candidate query, one scoring function, one `_tier` method).
- The honest limit is visible in the benchmark: equal amount, equal date and narratives that name nobody
  (`ambiguous`, 0 % recall) stay unmatched on purpose.
