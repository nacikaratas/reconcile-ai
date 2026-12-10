"""Loads a Scenario straight into the database (bypassing the gateway) with stable external ids."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass

import psycopg

from reconcile.simulation.scenario import CURRENCY, Scenario


@dataclass(frozen=True)
class Loaded:
    account_id: int
    bank_ids: dict[str, int]  # voucher -> id
    ledger_ids: dict[str, int]  # doc_no -> id


def load_scenario(dsn: str, scenario: Scenario, account_name: str = "Main TRY account") -> Loaded:
    with psycopg.connect(dsn) as conn:
        account_id = conn.execute(
            "INSERT INTO bank_accounts (name, currency) VALUES (%s, %s) RETURNING id", (account_name, CURRENCY)
        ).fetchone()[0]  # type: ignore[index]
        statement_id = conn.execute(
            "INSERT INTO statements (account_id, format, file_name, file_sha256, line_count, inserted_count) "
            "VALUES (%s, 'csv', 'scenario.csv', %s, %s, %s) RETURNING id",
            (account_id, hashlib.sha256(account_name.encode()).hexdigest(), len(scenario.bank), len(scenario.bank)),
        ).fetchone()[0]  # type: ignore[index]
        bank_ids: dict[str, int] = {}
        for row_no, b in enumerate(scenario.bank, start=1):
            bank_ids[b.voucher] = conn.execute(
                "INSERT INTO bank_transactions (account_id, statement_id, row_no, booking_date, amount, currency, description, "
                "counterparty, reference, external_id, dedupe_key) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id",
                (
                    account_id,
                    statement_id,
                    row_no,
                    b.day,
                    b.amount,
                    CURRENCY,
                    b.description,
                    b.counterparty,
                    b.reference,
                    b.voucher,
                    hashlib.sha256(b.voucher.encode()).hexdigest(),
                ),
            ).fetchone()[0]  # type: ignore[index]
        ledger_ids: dict[str, int] = {}
        for entry in scenario.ledger:
            ledger_ids[entry.doc_no] = conn.execute(
                "INSERT INTO ledger_entries (account_id, external_id, entry_date, amount, currency, description, counterparty, "
                "reference) VALUES (%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id",
                (
                    account_id,
                    entry.doc_no,
                    entry.day,
                    entry.amount,
                    CURRENCY,
                    entry.description,
                    entry.counterparty,
                    entry.reference,
                ),
            ).fetchone()[0]  # type: ignore[index]
    return Loaded(account_id, bank_ids, ledger_ids)
