"""PostgreSQL adapter. Candidate queries run in the database, on the partial indexes; scoring stays in Python."""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from typing import Any

import psycopg
from psycopg.rows import DictRow, dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from reconcile.application.ports import Embedder, SplitQuery, Unmatched
from reconcile.domain.models import Line, Pair, Proposal

LOCK_NAMESPACE = 7_200_010
EMBED_BATCH = 200
TRGM_THRESHOLD = "0.3"


def _line(row: dict[str, Any], prefix: str, day_key: str) -> Line:
    return Line(
        id=row[f"{prefix}_id"],
        day=row[f"{prefix}_{day_key}"],
        amount=row[f"{prefix}_amount"],
        currency=row[f"{prefix}_currency"],
        description_norm=row[f"{prefix}_description_norm"],
        counterparty_norm=row[f"{prefix}_counterparty_norm"],
        reference_key=row[f"{prefix}_reference_key"],
    )


def _cols(alias: str, prefix: str, day_col: str) -> str:
    return (
        f"{alias}.id AS {prefix}_id, {alias}.{day_col} AS {prefix}_day, {alias}.amount AS {prefix}_amount, "
        f"{alias}.currency AS {prefix}_currency, {alias}.description_norm AS {prefix}_description_norm, "
        f"{alias}.counterparty_norm AS {prefix}_counterparty_norm, {alias}.reference_key AS {prefix}_reference_key"
    )


_NOT_REJECTED = (
    "NOT EXISTS (SELECT 1 FROM match_rejections r WHERE r.bank_transaction_id = b.id AND r.ledger_entry_id = l.id)"
)
_PAIR_COLS = f"{_cols('b', 'b', 'booking_date')}, {_cols('l', 'l', 'entry_date')}"


class PgStore:
    def __init__(self, dsn: str, max_size: int = 6) -> None:
        self._pool: ConnectionPool[psycopg.Connection[DictRow]] = ConnectionPool(
            dsn, min_size=1, max_size=max_size, kwargs={"row_factory": dict_row}, open=True
        )

    def close(self) -> None:
        self._pool.close()

    # -- runs / locking ----------------------------------------------------------------------------------------------
    @contextmanager
    def try_lock(self, account_id: int) -> Iterator[bool]:
        """Session-level advisory lock on a dedicated connection: one reconciliation per account at a time."""
        with self._pool.connection() as conn:
            row = conn.execute("SELECT pg_try_advisory_lock(%s, %s) AS ok", (LOCK_NAMESPACE, account_id)).fetchone()
            conn.commit()
            acquired = bool(row and row["ok"])
            try:
                yield acquired
            finally:
                if acquired:
                    conn.execute("SELECT pg_advisory_unlock(%s, %s)", (LOCK_NAMESPACE, account_id))
                    conn.commit()

    def start_run(self, account_id: int) -> int:
        with self._pool.connection() as conn:
            row = conn.execute("INSERT INTO match_runs (account_id) VALUES (%s) RETURNING id", (account_id,)).fetchone()
            assert row is not None
            return int(row["id"])

    def finish_run(self, run_id: int, stats: dict[str, object]) -> None:
        with self._pool.connection() as conn:
            conn.execute("UPDATE match_runs SET finished_at = now(), stats = %s WHERE id = %s", (Jsonb(stats), run_id))

    def run_stats(self, run_id: int) -> dict[str, Any] | None:
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT id, account_id, started_at, finished_at, stats FROM match_runs WHERE id = %s", (run_id,)
            ).fetchone()
            return dict(row) if row else None

    # -- embeddings --------------------------------------------------------------------------------------------------
    def backfill_embeddings(self, account_id: int, embedder: Embedder) -> int:
        total = 0
        for table in ("bank_transactions", "ledger_entries"):
            while True:
                with self._pool.connection() as conn:
                    rows = conn.execute(
                        f"SELECT id, concat_ws(' ', counterparty, description, reference) AS txt FROM {table} "
                        "WHERE account_id = %s AND embedding IS NULL ORDER BY id LIMIT %s",
                        (account_id, EMBED_BATCH),
                    ).fetchall()
                    if not rows:
                        break
                    vectors = embedder.embed_many([r["txt"] for r in rows])
                    with conn.cursor() as cur:
                        cur.executemany(
                            f"UPDATE {table} SET embedding = %s::vector WHERE id = %s",
                            [(_vec(v), r["id"]) for v, r in zip(vectors, rows, strict=True)],
                        )
                    total += len(rows)
        return total

    # -- candidate queries -------------------------------------------------------------------------------------------
    def reference_pairs(self, account_id: int) -> list[Pair]:
        sql = f"""
            SELECT {_PAIR_COLS}
            FROM bank_transactions b
            JOIN ledger_entries l ON l.account_id = b.account_id AND l.reference_key = b.reference_key
                                 AND l.amount = b.amount AND l.currency = b.currency
            WHERE b.account_id = %s AND b.match_group_id IS NULL AND l.match_group_id IS NULL
              AND b.reference_key <> '' AND {_NOT_REJECTED}"""
        return self._pairs(sql, (account_id,))

    def amount_pairs(self, account_id: int, window_days: int) -> list[Pair]:
        sql = f"""
            SELECT {_PAIR_COLS}
            FROM bank_transactions b
            JOIN ledger_entries l ON l.account_id = b.account_id AND l.amount = b.amount AND l.currency = b.currency
                                 AND l.entry_date BETWEEN b.booking_date - %(w)s AND b.booking_date + %(w)s
            WHERE b.account_id = %(acc)s AND b.match_group_id IS NULL AND l.match_group_id IS NULL AND {_NOT_REJECTED}"""
        return self._pairs(sql, {"w": window_days, "acc": account_id})

    def neighbour_pairs(self, account_id: int, window_days: int, k: int) -> list[Pair]:
        sql = f"""
            SELECT {_PAIR_COLS}, 1 - (l.embedding <=> b.embedding) AS cosine
            FROM bank_transactions b
            CROSS JOIN LATERAL (
              SELECT l.* FROM ledger_entries l
              WHERE l.account_id = b.account_id AND l.match_group_id IS NULL AND l.embedding IS NOT NULL
                AND l.amount = b.amount AND l.currency = b.currency
                AND l.entry_date BETWEEN b.booking_date - %(w)s AND b.booking_date + %(w)s
                AND {_NOT_REJECTED}
              ORDER BY l.embedding <=> b.embedding, l.id
              LIMIT %(k)s) l
            WHERE b.account_id = %(acc)s AND b.match_group_id IS NULL AND b.embedding IS NOT NULL"""
        return self._pairs(sql, {"w": window_days, "k": k, "acc": account_id})

    def _pairs(self, sql: str, params: Sequence[Any] | dict[str, Any]) -> list[Pair]:
        with self._pool.connection() as conn:
            rows = conn.execute(sql, params).fetchall()
        return [
            Pair(
                _line(r, "b", "day"), _line(r, "l", "day"), float(r["cosine"]) if r.get("cosine") is not None else None
            )
            for r in rows
        ]

    def split_queries(self, account_id: int, window_days: int, pool_size: int) -> list[SplitQuery]:
        """1-N: one bank line vs several ledger entries. N-1: one ledger entry vs several bank lines."""
        return self._splits(account_id, window_days, pool_size, anchor_is_bank=True) + self._splits(
            account_id, window_days, pool_size, anchor_is_bank=False
        )

    def _splits(self, account_id: int, window_days: int, pool_size: int, anchor_is_bank: bool) -> list[SplitQuery]:
        a_table, a_day, o_table, o_day = (
            ("bank_transactions", "booking_date", "ledger_entries", "entry_date")
            if anchor_is_bank
            else ("ledger_entries", "entry_date", "bank_transactions", "booking_date")
        )
        rejected = "NOT EXISTS (SELECT 1 FROM match_rejections r WHERE " + (
            "r.bank_transaction_id = a.id AND r.ledger_entry_id = o.id)"
            if anchor_is_bank
            else "r.bank_transaction_id = o.id AND r.ledger_entry_id = a.id)"
        )
        sql = f"""
            SELECT {_cols("a", "a", a_day)}, {_cols("o", "o", o_day)}, o.rel
            FROM {a_table} a
            CROSS JOIN LATERAL (
              SELECT o.*, GREATEST(similarity(o.counterparty_norm, a.counterparty_norm),
                                   similarity(o.description_norm, a.description_norm)) AS rel
              FROM {o_table} o
              WHERE o.account_id = a.account_id AND o.match_group_id IS NULL AND o.currency = a.currency
                AND o.{o_day} BETWEEN a.{a_day} - %(w)s AND a.{a_day} + %(w)s
                AND sign(o.amount) = sign(a.amount) AND abs(o.amount) < abs(a.amount)
                AND (o.counterparty_norm %% a.counterparty_norm OR o.description_norm %% a.description_norm
                     OR (a.reference_key <> '' AND o.reference_key = a.reference_key))
                AND {rejected}
              ORDER BY rel DESC, o.id
              LIMIT %(k)s) o
            WHERE a.account_id = %(acc)s AND a.match_group_id IS NULL
            ORDER BY a.id, o.rel DESC, o.id"""
        with self._pool.connection() as conn:
            conn.execute("SELECT set_config('pg_trgm.similarity_threshold', %s, false)", (TRGM_THRESHOLD,))
            rows = conn.execute(sql, {"w": window_days, "k": pool_size, "acc": account_id}).fetchall()
        grouped: dict[int, tuple[Line, list[tuple[Line, float]]]] = {}
        for r in rows:
            anchor = _line(r, "a", "day")
            grouped.setdefault(anchor.id, (anchor, []))[1].append((_line(r, "o", "day"), float(r["rel"])))
        return [SplitQuery(a, tuple(c), anchor_is_bank) for a, c in grouped.values()]

    # -- writes ------------------------------------------------------------------------------------------------------
    def persist(self, run_id: int, account_id: int, proposal: Proposal) -> int | None:
        """One transaction per group. ``None`` = somebody else got a line first, or the database refused the group
        (the deferred balance trigger is the last line of defence and fires at COMMIT)."""
        try:
            with self._pool.connection() as conn:
                row = conn.execute(
                    "INSERT INTO match_groups (account_id, run_id, tier, confidence, status, rationale) "
                    "VALUES (%s, %s, %s, %s, %s, %s) RETURNING id",
                    (
                        account_id,
                        run_id,
                        proposal.tier.value,
                        proposal.confidence,
                        proposal.status.value,
                        proposal.rationale,
                    ),
                ).fetchone()
                assert row is not None
                gid = int(row["id"])
                for table, ids in (("bank_transactions", proposal.bank_ids), ("ledger_entries", proposal.ledger_ids)):
                    cur = conn.execute(
                        f"UPDATE {table} SET match_group_id = %s "
                        "WHERE id = ANY(%s) AND account_id = %s AND match_group_id IS NULL",
                        (gid, list(ids), account_id),
                    )
                    if cur.rowcount != len(ids):
                        conn.rollback()
                        return None
            return gid
        except psycopg.errors.CheckViolation:
            return None

    def count_unmatched(self, account_id: int) -> Unmatched:
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT (SELECT count(*) FROM bank_transactions WHERE account_id = %(a)s AND match_group_id IS NULL) AS bank, "
                "(SELECT count(*) FROM ledger_entries WHERE account_id = %(a)s AND match_group_id IS NULL) AS ledger",
                {"a": account_id},
            ).fetchone()
            assert row is not None
            return Unmatched(bank=int(row["bank"]), ledger=int(row["ledger"]))


def _vec(values: Sequence[float]) -> str:
    return "[" + ",".join(f"{v:.6f}" for v in values) + "]"
