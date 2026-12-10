# Database design

PostgreSQL 16 with `pg_trgm` and `pgvector`. Schema: [`db/migrations/0001_schema.sql`](../db/migrations/0001_schema.sql).
Money is `NUMERIC(20,4)`; sign convention everywhere: positive = money in.

## ER diagram

```mermaid
erDiagram
    bank_accounts ||--o{ statements : has
    bank_accounts ||--o{ bank_transactions : owns
    bank_accounts ||--o{ ledger_entries : owns
    bank_accounts ||--o{ match_runs : has
    bank_accounts ||--o{ match_groups : has
    statements ||--o{ bank_transactions : contains
    match_runs ||--o{ match_groups : produced
    match_groups ||--o{ bank_transactions : "matches (0..N)"
    match_groups ||--o{ ledger_entries : "matches (0..N)"
    match_groups ||--o{ match_rejections : "remembered as"
    bank_transactions ||--o{ match_rejections : ""
    ledger_entries ||--o{ match_rejections : ""

    bank_accounts { bigint id PK; text iban UK; char3 currency }
    statements { bigint id PK; text format; char64 file_sha256 "UK per account"; numeric opening_balance; numeric closing_balance; bool balance_ok }
    bank_transactions { bigint id PK; date booking_date; numeric amount; text description_norm "generated"; text reference_key "generated"; char64 dedupe_key "UK per account"; vector256 embedding; bigint match_group_id FK }
    ledger_entries { bigint id PK; text external_id "UK per account"; date entry_date; numeric amount; text description_norm "generated"; vector256 embedding; bigint match_group_id FK }
    match_groups { bigint id PK; text tier; numeric confidence; text status; text rationale; text decided_by; timestamptz decided_at }
    match_rejections { bigint bank_transaction_id PK; bigint ledger_entry_id PK; bigint group_id FK }
```

## What the database enforces (so no client has to)

| Rule | Mechanism |
|---|---|
| A live match group is balanced to the cent, 1-1 / 1-N / N-1, one account, one currency | `assert_group_balanced()` from **deferred constraint triggers** on both line tables and on `match_groups` |
| A line is in at most one group | single `match_group_id` column; claims use `UPDATE … WHERE match_group_id IS NULL` |
| Group lifecycle only moves forward; decision facts are frozen | `guard_group_update()` trigger + `decision_recorded` CHECK |
| LLM matches never skip a human | `llm_needs_human` CHECK; manual matches are born approved (`manual_is_decided`) |
| A matched line's amount/currency cannot change | `forbid_matched_edit()` trigger |
| The same file or the same bank line cannot be imported twice | `UNIQUE(account_id, file_sha256)`, `UNIQUE(account_id, dedupe_key)`, partial unique `(account_id, external_id)` on the ledger |
| Text normalisation is identical in SQL and Python | `norm_text()` / `norm_key()` are `IMMUTABLE` SQL functions feeding **generated columns**; the test-suite asserts parity with the Python implementation and with `pg_trgm.similarity` |
| Rejected pairs are not proposed again | `match_rejections` + `NOT EXISTS` in every candidate query |

## Indexes and why

Everything hot is **partial on "still unmatched"** (`WHERE match_group_id IS NULL`): reconciliation only ever looks at
the open working set, which is tiny compared with the reconciled history.

| Index | Serves | Why this shape |
|---|---|---|
| `*_open_amount_date_idx (account_id, amount, date)` | tier 2/3 date-window join | equality on amount, range on date: one btree answers `amount = ? AND date BETWEEN ? AND ?` |
| `*_open_ref_idx (account_id, reference_key)` | tier 1 | equality on the normalised reference; excludes empty references |
| `ledger_open_desc_trgm_idx`, `ledger_open_cp_trgm_idx` (GIN `gin_trgm_ops`) | split candidate retrieval (`%`, `similarity()`) | amount differs in a split, so only text can find the parts |
| `ledger_open_embedding_idx` (HNSW `vector_cosine_ops`) | "similar entries" suggestions | nearest-neighbour search with no equality filter |
| `*_group_idx (match_group_id)` | group members, balance trigger | tiny: only matched rows |
| `match_groups_review_idx (account_id, confidence DESC) WHERE pending_review` | review queue | the queue is a small slice of all groups |

## Measured

`python -m reconcile explain` bulk-loads 126,000 bank + 126,000 ledger lines (6,000 per side still open; random data,
so the amount join is a stress shape rather than a realistic hit rate) into a scratch database and runs
`EXPLAIN (ANALYZE, BUFFERS)`. Full output: [`explain-queries.txt`](explain-queries.txt). Highlights:

**Partial vs full index** on the date-window join key:

| | size per side | tier 2/3 join |
|---|---|---|
| partial `WHERE match_group_id IS NULL` | **376 kB** | Merge Join, **15.6 ms** |
| full `(account_id, amount, date)` | 5,016 kB (13x larger) | Nested Loop driven by a trigram bitmap, 18.4 ms |

The plan on the partial index (6,000 open rows per side, 126,000 total):

```text
Merge Join (actual time=0.050..15.351 rows=6000 loops=1)
  Merge Cond: (b.amount = l.amount)
  Join Filter: ((l.currency = b.currency) AND (l.entry_date >= (b.booking_date - 3)) AND (l.entry_date <= (b.booking_date + 3)))
  ->  Index Scan using bank_open_amount_date_idx on bank_transactions b (actual time=0.030..7.186 rows=6000 loops=1)
  ->  Index Scan using ledger_open_amount_date_idx on ledger_entries l (actual time=0.015..4.100 rows=11999 loops=1)
Execution Time: 15.573 ms
```

**HNSW nearest neighbours** (5 closest open ledger entries by cosine distance, 126k rows): `Index Scan using
ledger_open_embedding_idx`, **0.48 ms**.

**Honest observations**

- The trigram `GIN` indexes are *not* used by the planner at 6,000 open rows: it prefers the small partial btree and
  filters. The GIN indexes matter when the open set is large (first reconciliation of a year of history). They cost
  1.2 MB + 2.9 MB here; drop them if your open sets stay small.
- Inside the engine the embedding tier filters on `amount = ?` first, so the btree wins there and HNSW is not used;
  HNSW serves the unfiltered suggestions query. I kept the tier's amount filter because an embedding match with a
  different amount is not a match.
- Figures come from one laptop run, not a benchmark suite.
