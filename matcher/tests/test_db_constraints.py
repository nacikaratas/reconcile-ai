"""The database is the last line of defence: whatever the application does, an unbalanced group cannot commit."""

from __future__ import annotations

import psycopg
import pytest

from tests import db_helpers as h

pytestmark = pytest.mark.integration


def _setup(dsn: str) -> tuple[psycopg.Connection, int]:
    conn = psycopg.connect(dsn)
    acc = h.account(conn)
    h.statement(conn, acc)
    conn.commit()
    return conn, acc


def test_balanced_one_to_one_group_commits(dsn: str) -> None:
    conn, acc = _setup(dsn)
    with h.committed(conn):
        g = h.group(conn, acc)
        h.assign(conn, "bank_transactions", [h.bank(conn, acc, "100.50")], g)
        h.assign(conn, "ledger_entries", [h.ledger(conn, acc, "100.50")], g)


def test_balanced_one_to_many_group_commits(dsn: str) -> None:
    conn, acc = _setup(dsn)
    with h.committed(conn):
        g = h.group(conn, acc)
        h.assign(conn, "bank_transactions", [h.bank(conn, acc, "1000.00")], g)
        h.assign(conn, "ledger_entries", [h.ledger(conn, acc, "400.00"), h.ledger(conn, acc, "600.00")], g)


def test_unbalanced_group_is_refused_at_commit(dsn: str) -> None:
    conn, acc = _setup(dsn)
    with pytest.raises(psycopg.errors.CheckViolation, match="unbalanced"):
        g = h.group(conn, acc)
        h.assign(conn, "bank_transactions", [h.bank(conn, acc, "100.00")], g)
        h.assign(conn, "ledger_entries", [h.ledger(conn, acc, "99.99")], g)
        conn.commit()


def test_group_can_be_assembled_in_any_order_inside_a_transaction(dsn: str) -> None:
    """Deferred: the ledger side may be attached after the bank side, only the final state is judged."""
    conn, acc = _setup(dsn)
    with h.committed(conn):
        l1, l2 = h.ledger(conn, acc, "40.00"), h.ledger(conn, acc, "60.00")
        b = h.bank(conn, acc, "100.00")
        g = h.group(conn, acc)
        h.assign(conn, "ledger_entries", [l1], g)  # temporarily unbalanced
        h.assign(conn, "bank_transactions", [b], g)
        h.assign(conn, "ledger_entries", [l2], g)


def test_many_to_many_group_is_refused(dsn: str) -> None:
    conn, acc = _setup(dsn)
    with pytest.raises(psycopg.errors.CheckViolation, match="N-N"):
        g = h.group(conn, acc)
        h.assign(conn, "bank_transactions", [h.bank(conn, acc, "50.00"), h.bank(conn, acc, "50.00")], g)
        h.assign(conn, "ledger_entries", [h.ledger(conn, acc, "50.00"), h.ledger(conn, acc, "50.00")], g)
        conn.commit()


def test_empty_group_and_one_sided_group_are_refused(dsn: str) -> None:
    conn, acc = _setup(dsn)
    with pytest.raises(psycopg.errors.CheckViolation, match="at least one"):
        h.group(conn, acc)
        conn.commit()
    conn.rollback()
    with pytest.raises(psycopg.errors.CheckViolation, match="at least one"):
        g = h.group(conn, acc)
        h.assign(conn, "bank_transactions", [h.bank(conn, acc, "10.00")], g)
        conn.commit()


def test_mixed_currency_and_mixed_account_groups_are_refused(dsn: str) -> None:
    conn, acc = _setup(dsn)
    with pytest.raises(psycopg.errors.CheckViolation, match="currenc"):
        g = h.group(conn, acc)
        h.assign(conn, "bank_transactions", [h.bank(conn, acc, "10.00", currency="EUR")], g)
        h.assign(conn, "ledger_entries", [h.ledger(conn, acc, "10.00", currency="TRY")], g)
        conn.commit()
    conn.rollback()
    other = h.account(conn, "Other")
    with pytest.raises(psycopg.errors.CheckViolation, match="mixes accounts"):
        g = h.group(conn, acc)
        h.assign(conn, "bank_transactions", [h.bank(conn, acc, "10.00")], g)
        h.assign(conn, "ledger_entries", [h.ledger(conn, other, "10.00")], g)
        conn.commit()


def test_a_line_cannot_belong_to_two_groups_by_construction(dsn: str) -> None:
    """match_group_id is a single column: a second assignment *moves* the line and the old group then fails balance."""
    conn, acc = _setup(dsn)
    with h.committed(conn):
        g1 = h.group(conn, acc)
        b, lg = h.bank(conn, acc, "10.00"), h.ledger(conn, acc, "10.00")
        h.assign(conn, "bank_transactions", [b], g1)
        h.assign(conn, "ledger_entries", [lg], g1)
    with pytest.raises(psycopg.errors.CheckViolation):
        g2 = h.group(conn, acc)
        h.assign(conn, "bank_transactions", [b], g2)
        h.assign(conn, "ledger_entries", [h.ledger(conn, acc, "10.00")], g2)
        conn.commit()


def test_matched_line_amount_is_frozen(dsn: str) -> None:
    conn, acc = _setup(dsn)
    with h.committed(conn):
        g = h.group(conn, acc)
        b = h.bank(conn, acc, "10.00")
        h.assign(conn, "bank_transactions", [b], g)
        h.assign(conn, "ledger_entries", [h.ledger(conn, acc, "10.00")], g)
    with pytest.raises(psycopg.errors.CheckViolation, match="unmatch it first"):
        conn.execute("UPDATE bank_transactions SET amount = 11 WHERE id = %s", (b,))
    conn.rollback()


def test_group_status_machine_and_frozen_facts(dsn: str) -> None:
    conn, acc = _setup(dsn)
    with h.committed(conn):
        g = h.group(conn, acc, "pending_review")
        h.assign(conn, "bank_transactions", [h.bank(conn, acc, "5.00")], g)
        h.assign(conn, "ledger_entries", [h.ledger(conn, acc, "5.00")], g)
    with pytest.raises(psycopg.errors.CheckViolation, match="immutable"):
        conn.execute("UPDATE match_groups SET confidence = 0.1 WHERE id = %s", (g,))
    conn.rollback()
    conn.execute("UPDATE match_groups SET status = 'approved', decided_at = now() WHERE id = %s", (g,))
    conn.commit()
    with pytest.raises(psycopg.errors.CheckViolation, match="illegal match group transition"):
        conn.execute("UPDATE match_groups SET status = 'pending_review', decided_at = NULL WHERE id = %s", (g,))
    conn.rollback()
    conn.execute("UPDATE match_groups SET status = 'rejected' WHERE id = %s", (g,))
    conn.commit()


def test_table_checks_llm_never_auto_and_decision_recorded(dsn: str) -> None:
    conn, acc = _setup(dsn)
    with pytest.raises(psycopg.errors.CheckViolation, match="llm_needs_human"):
        conn.execute(
            "INSERT INTO match_groups (account_id, tier, confidence, status, rationale) VALUES (%s,'llm',0.9,'auto_matched','x')",
            (acc,),
        )
    conn.rollback()
    with pytest.raises(psycopg.errors.CheckViolation, match="decision_recorded"):
        conn.execute(
            "INSERT INTO match_groups (account_id, tier, confidence, status, rationale) VALUES (%s,'fuzzy',0.9,'approved','x')",
            (acc,),
        )
    conn.rollback()
    with pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(
            "INSERT INTO bank_transactions (account_id, statement_id, row_no, booking_date, amount, currency, dedupe_key) VALUES (%s, 1, 1, '2026-11-01', 0, 'TRY', 'x')",
            (acc,),
        )
    conn.rollback()
    with pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(
            "INSERT INTO match_groups (account_id, tier, confidence, status, rationale) VALUES (%s,'fuzzy',1.2,'pending_review','x')",
            (acc,),
        )
    conn.rollback()


def test_import_dedupe_key_is_unique_per_account(dsn: str) -> None:
    conn, acc = _setup(dsn)
    h.bank(conn, acc, "1.00")
    conn.commit()
    with pytest.raises(psycopg.errors.UniqueViolation):
        conn.execute(
            "INSERT INTO bank_transactions (account_id, statement_id, row_no, booking_date, amount, currency, dedupe_key) "
            "SELECT account_id, statement_id, 99, booking_date, amount, currency, dedupe_key FROM bank_transactions LIMIT 1"
        )
    conn.rollback()
