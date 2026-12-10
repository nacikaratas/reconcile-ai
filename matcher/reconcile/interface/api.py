from __future__ import annotations

from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from reconcile.application.engine import ReconciliationEngine, RunBusyError, RunReport
from reconcile.infrastructure.pg_store import PgStore


class RunRequest(BaseModel):
    account_id: int = Field(gt=0)


class TierOut(BaseModel):
    tier: str
    proposed: int
    auto_matched: int
    pending_review: int
    skipped: int


class RunOut(BaseModel):
    run_id: int
    embedded: int
    tiers: list[TierOut]
    unmatched_bank: int
    unmatched_ledger: int


def _out(report: RunReport) -> RunOut:
    return RunOut(
        run_id=report.run_id,
        embedded=report.embedded,
        tiers=[
            TierOut(
                tier=t.tier.value,
                proposed=t.proposed,
                auto_matched=t.auto_matched,
                pending_review=t.pending_review,
                skipped=t.skipped,
            )
            for t in report.tiers
        ],
        unmatched_bank=report.unmatched_bank,
        unmatched_ledger=report.unmatched_ledger,
    )


def create_app(engine: ReconciliationEngine, store: PgStore, cors_origins: list[str]) -> FastAPI:
    app = FastAPI(title="reconcile-ai matcher", version="1.0.0", description="Tiered bank reconciliation engine")
    app.add_middleware(CORSMiddleware, allow_origins=cors_origins, allow_methods=["*"], allow_headers=["*"])

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.post("/runs", response_model=RunOut, responses={409: {"description": "a run is already in progress"}})
    def start_run(body: RunRequest) -> RunOut:
        try:
            return _out(engine.run(body.account_id))
        except RunBusyError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.get("/runs/{run_id}")
    def get_run(run_id: int) -> dict[str, Any]:
        found = store.run_stats(run_id)
        if found is None:
            raise HTTPException(status_code=404, detail="run not found")
        return found

    return app
