from __future__ import annotations

from collections.abc import Sequence
from contextlib import AbstractContextManager
from dataclasses import dataclass
from typing import Protocol

from reconcile.domain.models import Line, Pair, Proposal


@dataclass(frozen=True, slots=True)
class SplitQuery:
    """An anchor line and the plausible counter-side lines that might add up to it (1-N or N-1)."""

    anchor: Line
    candidates: tuple[tuple[Line, float], ...]  # (line, relevance)
    anchor_is_bank: bool


@dataclass(frozen=True, slots=True)
class Verdict:
    ledger_id: int | None  # None = "none of these"
    confidence: float
    reason: str


@dataclass(frozen=True, slots=True)
class Unmatched:
    bank: int
    ledger: int


class Store(Protocol):
    def try_lock(self, account_id: int) -> AbstractContextManager[bool]: ...
    def start_run(self, account_id: int) -> int: ...
    def finish_run(self, run_id: int, stats: dict[str, object]) -> None: ...
    def backfill_embeddings(self, account_id: int, embedder: Embedder) -> int: ...
    def reference_pairs(self, account_id: int) -> list[Pair]: ...
    def amount_pairs(self, account_id: int, window_days: int) -> list[Pair]: ...
    def split_queries(self, account_id: int, window_days: int, pool_size: int) -> list[SplitQuery]: ...
    def neighbour_pairs(self, account_id: int, window_days: int, k: int) -> list[Pair]: ...
    def persist(self, run_id: int, account_id: int, proposal: Proposal) -> int | None: ...
    def count_unmatched(self, account_id: int) -> Unmatched: ...


class Embedder(Protocol):
    def embed_many(self, texts: Sequence[str]) -> list[list[float]]: ...


class Referee(Protocol):
    def decide(self, bank: Line, candidates: Sequence[Pair]) -> Verdict: ...
