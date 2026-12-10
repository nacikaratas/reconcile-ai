from __future__ import annotations

import os
from collections.abc import Iterator

import psycopg
import pytest
from testcontainers.community.postgres import PostgresContainer

from reconcile.application.engine import ReconciliationEngine
from reconcile.infrastructure.embedders import HashingEmbedder
from reconcile.infrastructure.migrate import migrate
from reconcile.infrastructure.pg_store import PgStore
from reconcile.infrastructure.referees import HeuristicReferee

# Ryuk (the reaper sidecar) cannot publish its port on some Docker Desktop setups; fixtures stop their own container.
os.environ.setdefault("TESTCONTAINERS_RYUK_DISABLED", "true")


@pytest.fixture(scope="session")
def dsn() -> Iterator[str]:
    """A real PostgreSQL 16 with pgvector, migrated with the exact SQL files the services ship."""
    with PostgresContainer(
        "pgvector/pgvector:pg16", username="postgres", password="postgres", dbname="reconcile"
    ) as pg:
        url = pg.get_connection_url().replace("postgresql+psycopg2://", "postgresql://")
        migrate(url)
        yield url


@pytest.fixture(autouse=True)
def _clean(request: pytest.FixtureRequest) -> None:
    if "dsn" not in request.fixturenames:
        return
    url: str = request.getfixturevalue("dsn")
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute(
            "TRUNCATE match_rejections, bank_transactions, ledger_entries, match_groups, match_runs, statements, "
            "bank_accounts RESTART IDENTITY CASCADE"
        )


@pytest.fixture
def store(dsn: str) -> Iterator[PgStore]:
    s = PgStore(dsn)
    yield s
    s.close()


@pytest.fixture
def engine(store: PgStore) -> ReconciliationEngine:
    return ReconciliationEngine(store, HashingEmbedder(), HeuristicReferee())
