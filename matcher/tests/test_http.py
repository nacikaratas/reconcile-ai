from __future__ import annotations

from datetime import date

import psycopg
import pytest
from fastapi.testclient import TestClient

from reconcile.application.engine import ReconciliationEngine
from reconcile.infrastructure.pg_store import PgStore
from reconcile.interface.api import create_app
from tests import db_helpers as h

pytestmark = pytest.mark.integration


@pytest.fixture
def client(engine: ReconciliationEngine, store: PgStore) -> TestClient:
    return TestClient(create_app(engine, store, ["http://localhost:3003"]))


def test_health(client: TestClient) -> None:
    assert client.get("/health").json() == {"status": "ok"}


def test_run_endpoint_and_run_lookup(dsn: str, client: TestClient) -> None:
    with psycopg.connect(dsn, autocommit=True) as conn:
        acc = h.account(conn)
        h.statement(conn, acc)
        h.bank(conn, acc, "10.10", date(2026, 11, 3), reference="R9")
        h.ledger(conn, acc, "10.10", date(2026, 11, 3), reference="R9")
    body = client.post("/runs", json={"account_id": acc}).json()
    assert body["tiers"][0] == {"tier": "exact", "proposed": 1, "auto_matched": 1, "pending_review": 0, "skipped": 0}
    assert body["unmatched_bank"] == 0
    assert client.get(f"/runs/{body['run_id']}").json()["stats"]["unmatched_ledger"] == 0
    assert client.get("/runs/424242").status_code == 404


def test_run_validates_input(client: TestClient) -> None:
    assert client.post("/runs", json={"account_id": 0}).status_code == 422
    assert client.post("/runs", json={}).status_code == 422
