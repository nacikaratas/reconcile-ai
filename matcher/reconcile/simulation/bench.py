"""Index benchmark: bulk-loads a realistic history (most lines already reconciled, a small open working set) into a
scratch database and prints EXPLAIN (ANALYZE, BUFFERS) for the engine's candidate queries, plus the size of the
partial indexes versus full ones. Usage: python -m reconcile explain  (needs DATABASE_URL pointing at a PostgreSQL
server with pgvector; it creates and drops its own database)."""

from __future__ import annotations

import os
import sys

import psycopg

from reconcile.infrastructure.migrate import migrate

HISTORY = 120_000  # reconciled rows per side
OPEN = 6_000  # still-open rows per side
WORDS = [
    "havale",
    "eft",
    "fatura",
    "odeme",
    "acme",
    "boreas",
    "cinar",
    "delta",
    "ege",
    "fenix",
    "gokova",
    "hera",
    "ipek",
    "jupiter",
    "kuzey",
    "lidya",
    "marmara",
    "nova",
    "olimpos",
    "pinar",
    "ruzgar",
    "secuk",
    "toros",
    "umut",
    "vega",
    "yildiz",
    "zeytin",
    "hizmet",
    "bedeli",
    "kira",
    "abonelik",
    "malzeme",
    "tahsilat",
]


def _desc_sql(seed: str) -> str:
    n = len(WORDS)
    parts = [f"(array{WORDS!r})[1 + floor(random() * {n})::int]" for _ in range(4)]
    return f"concat_ws(' ', {', '.join(parts)}) /* {seed} */"


def main() -> None:
    base = os.environ.get("DATABASE_URL", "postgresql://postgres:postgres@localhost:5434/postgres")
    admin = psycopg.conninfo.make_conninfo(base, dbname="postgres")
    name = "reconcile_bench"
    with psycopg.connect(admin, autocommit=True) as conn:
        conn.execute(f"DROP DATABASE IF EXISTS {name}")
        conn.execute(f"CREATE DATABASE {name}")
    dsn = psycopg.conninfo.make_conninfo(base, dbname=name)
    migrate(dsn)
    out = sys.stdout
    with psycopg.connect(dsn, autocommit=True) as conn:
        conn.execute("INSERT INTO bank_accounts (name, currency) VALUES ('bench', 'TRY')")
        conn.execute(
            "INSERT INTO statements (account_id, format, file_name, file_sha256, line_count, inserted_count) VALUES (1,'csv','b',repeat('b',64),0,0)"
        )
        conn.execute("ALTER TABLE bank_transactions DISABLE TRIGGER USER")
        conn.execute("ALTER TABLE ledger_entries DISABLE TRIGGER USER")
        conn.execute("ALTER TABLE match_groups DISABLE TRIGGER USER")
        conn.execute(
            "INSERT INTO match_groups (account_id, tier, confidence, status, rationale, decided_at) VALUES (1,'manual',1,'approved','bulk',now())"
        )
        conn.execute("ALTER TABLE match_groups ENABLE TRIGGER USER")
        total = HISTORY + OPEN
        emb = "(SELECT array_agg(random())::vector FROM generate_series(1, 256))"
        conn.execute(
            f"""INSERT INTO bank_transactions (account_id, statement_id, row_no, booking_date, amount, currency, description, counterparty,
                  reference, dedupe_key, embedding, match_group_id)
                SELECT 1, 1, g, date '2025-01-01' + (g % 700), CASE WHEN g > {HISTORY} THEN 10 + ((g - {HISTORY}) % {OPEN // 2}) * 1.37 ELSE round((random() * 50000)::numeric, 2) + 0.01 END, 'TRY',
                  {_desc_sql("b")}, 'party ' || (g % 400), CASE WHEN g % 3 = 0 THEN 'INV-' || g ELSE '' END, md5(g::text), {emb},
                  CASE WHEN g <= {HISTORY} THEN 1 END
                FROM generate_series(1, {total}) g"""
        )
        conn.execute(
            f"""INSERT INTO ledger_entries (account_id, entry_date, amount, currency, description, counterparty, reference, embedding, match_group_id)
                SELECT 1, date '2025-01-01' + (g % 700), CASE WHEN g > {HISTORY} THEN 10 + ((g - {HISTORY}) % {OPEN // 2}) * 1.37 ELSE round((random() * 50000)::numeric, 2) + 0.01 END, 'TRY',
                  {_desc_sql("l")}, 'party ' || (g % 400), CASE WHEN g % 3 = 0 THEN 'INV-' || g ELSE '' END, {emb},
                  CASE WHEN g <= {HISTORY} THEN 1 END
                FROM generate_series(1, {total}) g"""
        )
        conn.execute("ALTER TABLE bank_transactions ENABLE TRIGGER USER")
        conn.execute("ALTER TABLE ledger_entries ENABLE TRIGGER USER")
        conn.execute("ANALYZE")

        def explain(title: str, sql: str, params: tuple[object, ...] | None = None) -> None:
            out.write(f"\n=== {title} ===\n")
            for (line,) in conn.execute("EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING ON) " + sql, params):
                out.write(line + "\n")

        out.write(f"rows: {total:,} bank + {total:,} ledger, of which {OPEN:,} per side are still unmatched\n")
        sizes = conn.execute(
            """SELECT indexrelid::regclass::text, pg_size_pretty(pg_relation_size(indexrelid)) FROM pg_index
               WHERE indrelid IN ('bank_transactions'::regclass, 'ledger_entries'::regclass) ORDER BY 1"""
        ).fetchall()
        out.write("\nindex sizes (partial indexes cover only the open working set):\n")
        for n, s in sizes:
            out.write(f"  {n:40} {s}\n")
        (table_size,) = conn.execute("SELECT pg_size_pretty(pg_relation_size('ledger_entries'))").fetchone() or ("?",)
        out.write(f"  {'ledger_entries (table)':40} {table_size}\n")

        explain(
            "tier 2/3: same amount within +-3 days (open lines only)",
            """SELECT b.id, l.id FROM bank_transactions b JOIN ledger_entries l
               ON l.account_id = b.account_id AND l.amount = b.amount AND l.currency = b.currency
              AND l.entry_date BETWEEN b.booking_date - 3 AND b.booking_date + 3
               WHERE b.account_id = 1 AND b.match_group_id IS NULL AND l.match_group_id IS NULL""",
        )
        explain(
            "tier 1: equal reference key",
            """SELECT b.id, l.id FROM bank_transactions b JOIN ledger_entries l
               ON l.account_id = b.account_id AND l.reference_key = b.reference_key AND l.amount = b.amount
               WHERE b.account_id = 1 AND b.match_group_id IS NULL AND l.match_group_id IS NULL AND b.reference_key <> ''""",
        )
        conn.execute("SELECT set_config('pg_trgm.similarity_threshold', '0.3', false)")
        explain(
            "split: trigram candidates for one bank line (GIN)",
            """SELECT o.id, similarity(o.counterparty_norm, 'party 17') AS rel FROM ledger_entries o
               WHERE o.account_id = 1 AND o.match_group_id IS NULL AND (o.counterparty_norm % 'party 17' OR o.description_norm % 'havale acme fatura odeme')
               ORDER BY rel DESC LIMIT 15""",
        )
        explain(
            "suggestions: 5 nearest open ledger entries by cosine distance (HNSW)",
            """SELECT o.id FROM ledger_entries o WHERE o.account_id = 1 AND o.match_group_id IS NULL
               ORDER BY o.embedding <=> (SELECT embedding FROM bank_transactions WHERE id = 120500) LIMIT 5""",
        )
        # what the partial index buys: same amount-window query with full indexes instead
        conn.execute("DROP INDEX bank_open_amount_date_idx, ledger_open_amount_date_idx")
        conn.execute("CREATE INDEX bank_full_idx ON bank_transactions (account_id, amount, booking_date)")
        conn.execute("CREATE INDEX ledger_full_idx ON ledger_entries (account_id, amount, entry_date)")
        conn.execute("ANALYZE")
        out.write("\nfull (non-partial) composite indexes for comparison:\n")
        for n, s in conn.execute(
            "SELECT indexrelid::regclass::text, pg_size_pretty(pg_relation_size(indexrelid)) FROM pg_index WHERE indexrelid::regclass::text IN ('bank_full_idx','ledger_full_idx') ORDER BY 1"
        ):
            out.write(f"  {n:40} {s}\n")
        explain(
            "tier 2/3 again with FULL indexes",
            """SELECT b.id, l.id FROM bank_transactions b JOIN ledger_entries l
               ON l.account_id = b.account_id AND l.amount = b.amount AND l.currency = b.currency
              AND l.entry_date BETWEEN b.booking_date - 3 AND b.booking_date + 3
               WHERE b.account_id = 1 AND b.match_group_id IS NULL AND l.match_group_id IS NULL""",
        )
    with psycopg.connect(admin, autocommit=True) as conn:
        conn.execute(f"DROP DATABASE IF EXISTS {name}")
