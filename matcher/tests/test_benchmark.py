"""Regression guard on the synthetic month: floors, not targets. The numbers in the README come from the same run."""

from __future__ import annotations

import pytest

from reconcile.simulation.evaluate import evaluate
from reconcile.simulation.scenario import build_scenario

pytestmark = pytest.mark.integration


def test_benchmark_floors(dsn: str) -> None:
    ev = evaluate(dsn, build_scenario())
    assert ev.auto_precision >= 0.98, "auto-matches must be (almost) never wrong"
    assert ev.recall >= 0.90
    assert ev.noise_auto_matched == 0, "traps and fees must never be auto-matched"
    # the limit we document: equal amount, equal date, no distinguishing text stays unmatched
    assert ev.by_kind["ambiguous"][0] == 0
    assert ev.by_kind["exact"] == (36, 36)
    assert ev.by_kind["split_1n"][0] == ev.by_kind["split_1n"][1]


def test_scenario_is_reproducible() -> None:
    a, b = build_scenario(7), build_scenario(7)
    assert [(x.voucher, x.amount, x.description) for x in a.bank] == [
        (x.voucher, x.amount, x.description) for x in b.bank
    ]
    assert [t.kind for t in a.truth] == [t.kind for t in b.truth]
