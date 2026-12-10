# ADR 0002: A match is a balanced group, enforced by a deferred constraint trigger

- Status: accepted
- Date: 2026-12-10

## Context

Real matches are not only 1-1: one transfer pays three invoices (1-N), one card-settlement ledger entry is made of
several bank lines (N-1). The invariant that matters for the books is "what the bank shows equals what the ledger
shows". Two writers touch matches: the Python engine and the NestJS review API (manual matches, approvals,
rejections), and an analyst may click while a run is in progress.

Options for the model: a pair table (`bank_id, ledger_id`), a link table per side, or a `match_group_id` column on both
line tables pointing at a group row.

## Decision

- A `match_groups` row represents the decision (tier, confidence, rationale, status, who decided). Both
  `bank_transactions` and `ledger_entries` carry a nullable `match_group_id`.
- A line belongs to **at most one group by construction** (single column), so double matching is structurally
  impossible; the engine claims lines with `UPDATE … WHERE match_group_id IS NULL` and checks the row count.
- A **deferred constraint trigger** judges the group at COMMIT: at least one line on each side, not N-N, sums equal to
  the cent (`NUMERIC(20,4)`), one currency, one account. Deferred, so a group can be assembled line by line inside one
  transaction.
- Status transitions are guarded by a trigger (`pending_review|auto_matched → approved|rejected`, `approved → rejected`),
  and a group's tier/confidence/rationale are frozen. Matched lines cannot change amount.
- Rejecting a group releases its lines and writes every bank × ledger pair into `match_rejections`; every candidate
  query excludes those pairs.

## Consequences

- No application path (engine, API, a future script, a psql session) can commit an unbalanced match; the engine's
  `persist` treats the trigger as its last line of defence and reports a skipped group.
- The review API is small: approve / reject / manual-match are each one short transaction, serialised per group with
  `SELECT … FOR UPDATE`.
- N-N groups are refused. They exist in real life, but they make "which line paid which" unanswerable; a reviewer
  splits them. Listed on the roadmap.
- Two services share one schema. Migrations are plain SQL files applied by a tiny runner in both services under the
  same advisory lock, so whichever starts first migrates.
