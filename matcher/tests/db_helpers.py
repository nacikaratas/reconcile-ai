"""Tiny fixtures for integration tests: insert accounts and lines with the minimum noise."""

from __future__ import annotations

import hashlib
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date

import psycopg


def account(conn: psycopg.Connection, name: str = "Main", currency: str = "TRY") -> int:
    return int(
        conn.execute(
            "INSERT INTO bank_accounts (name, currency) VALUES (%s, %s) RETURNING id", (name, currency)
        ).fetchone()[0]  # type: ignore[index]
    )


def statement(conn: psycopg.Connection, account_id: int) -> int:
    return int(
        conn.execute(
            "INSERT INTO statements (account_id, format, file_name, file_sha256, line_count, inserted_count) "
            "VALUES (%s, 'csv', 'f.csv', %s, 0, 0) RETURNING id",
            (account_id, hashlib.sha256(str(account_id).encode()).hexdigest()),
        ).fetchone()[0]  # type: ignore[index]
    )


_counter = 0


def bank(
    conn: psycopg.Connection,
    account_id: int,
    amount: str,
    day: date = date(2026, 11, 10),
    description: str = "",
    counterparty: str = "",
    reference: str = "",
    currency: str = "TRY",
) -> int:
    global _counter
    _counter += 1
    return int(
        conn.execute(
            "INSERT INTO bank_transactions (account_id, statement_id, row_no, booking_date, amount, currency, description, "
            "counterparty, reference, dedupe_key) VALUES (%s, (SELECT min(id) FROM statements WHERE account_id=%s), %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id",
            (
                account_id,
                account_id,
                _counter,
                day,
                amount,
                currency,
                description,
                counterparty,
                reference,
                hashlib.sha256(f"b{_counter}".encode()).hexdigest(),
            ),
        ).fetchone()[0]  # type: ignore[index]
    )


def ledger(
    conn: psycopg.Connection,
    account_id: int,
    amount: str,
    day: date = date(2026, 11, 10),
    description: str = "",
    counterparty: str = "",
    reference: str = "",
    currency: str = "TRY",
) -> int:
    return int(
        conn.execute(
            "INSERT INTO ledger_entries (account_id, entry_date, amount, currency, description, counterparty, reference) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING id",
            (account_id, day, amount, currency, description, counterparty, reference),
        ).fetchone()[0]  # type: ignore[index]
    )


def group(conn: psycopg.Connection, account_id: int, status: str = "pending_review", tier: str = "fuzzy") -> int:
    decided = "now()" if status in ("approved", "rejected") else "NULL"
    return int(
        conn.execute(
            f"INSERT INTO match_groups (account_id, tier, confidence, status, rationale, decided_at) VALUES (%s, %s, 0.9, %s, 'test', {decided}) RETURNING id",
            (account_id, tier, status),
        ).fetchone()[0]  # type: ignore[index]
    )


def assign(conn: psycopg.Connection, table: str, ids: list[int], group_id: int) -> None:
    conn.execute(f"UPDATE {table} SET match_group_id = %s WHERE id = ANY(%s)", (group_id, ids))


@contextmanager
def committed(conn: psycopg.Connection) -> Iterator[None]:
    """Commit at the end of the block (deferred constraint triggers fire here) and keep the connection open."""
    yield
    conn.commit()
