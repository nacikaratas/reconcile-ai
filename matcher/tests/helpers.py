from __future__ import annotations

from datetime import date
from decimal import Decimal

from reconcile.domain.models import Line, Pair
from reconcile.domain.text import norm_key, norm_text


def line(
    id: int,
    amount: str = "100.00",
    day: date = date(2026, 11, 10),
    description: str = "",
    counterparty: str = "",
    reference: str = "",
    currency: str = "TRY",
) -> Line:
    return Line(
        id=id,
        day=day,
        amount=Decimal(amount),
        currency=currency,
        description_norm=norm_text(description),
        counterparty_norm=norm_text(counterparty),
        reference_key=norm_key(reference),
    )


def pair(bank: Line, ledger: Line, cosine: float | None = None) -> Pair:
    return Pair(bank, ledger, cosine)
