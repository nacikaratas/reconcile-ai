from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from enum import StrEnum

MINOR_SCALE = Decimal(10_000)  # NUMERIC(20,4)


class Tier(StrEnum):
    EXACT = "exact"
    AMOUNT_DATE = "amount_date"
    FUZZY = "fuzzy"
    SPLIT = "split"
    EMBEDDING = "embedding"
    LLM = "llm"


class GroupStatus(StrEnum):
    AUTO_MATCHED = "auto_matched"
    PENDING_REVIEW = "pending_review"


@dataclass(frozen=True, slots=True)
class Line:
    """One side of a reconciliation: a bank transaction or a ledger entry (same shape, same sign convention)."""

    id: int
    day: date
    amount: Decimal
    currency: str
    description_norm: str
    counterparty_norm: str
    reference_key: str

    @property
    def minor(self) -> int:
        """Exact integer amount in 1/10000 units; sums of Decimals never touch floats."""
        return int(self.amount * MINOR_SCALE)

    @property
    def text(self) -> str:
        return " ".join(p for p in (self.counterparty_norm, self.description_norm, self.reference_key.lower()) if p)


@dataclass(frozen=True, slots=True)
class Pair:
    bank: Line
    ledger: Line
    # cosine similarity from pgvector; only set by the embedding / llm candidate queries
    cosine: float | None = None

    @property
    def days_apart(self) -> int:
        return abs((self.bank.day - self.ledger.day).days)


@dataclass(frozen=True, slots=True)
class Proposal:
    """A decision the engine wants to persist: these bank lines balance those ledger entries."""

    tier: Tier
    bank_ids: tuple[int, ...]
    ledger_ids: tuple[int, ...]
    confidence: float
    status: GroupStatus
    rationale: str


@dataclass(frozen=True, slots=True)
class Policy:
    """Every tunable number in one place (no magic numbers in the tiers)."""

    auto_threshold: float = 0.85  # confidence at or above which a non-LLM match skips the review queue
    amount_date_window_days: int = 3
    fuzzy_window_days: int = 10
    fuzzy_min_score: float = 0.60
    fuzzy_margin: float = 0.08
    split_window_days: int = 10
    split_pool_size: int = 15
    split_max_parts: int = 4
    split_min_relevance: float = 0.30
    embedding_window_days: int = 45
    embedding_neighbours: int = 3
    embedding_min_cosine: float = 0.55
    embedding_margin: float = 0.05
    llm_window_days: int = 45
    llm_candidates: int = 4
    llm_max_confidence: float = 0.80
    llm_max_calls: int = 50
