"""Benchmark: run the engine on the synthetic month and compare every match group with the ground truth."""

from __future__ import annotations

import io
import os
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from typing import Any

import psycopg

from reconcile.application.engine import ReconciliationEngine, RunReport
from reconcile.domain.models import Policy
from reconcile.infrastructure.embedders import HashingEmbedder
from reconcile.infrastructure.pg_store import PgStore
from reconcile.infrastructure.referees import HeuristicReferee
from reconcile.simulation.loader import load_scenario
from reconcile.simulation.scenario import Scenario, build_scenario


@dataclass
class Evaluation:
    truth_groups: int = 0
    found_correct: int = 0  # truth group reproduced exactly (same lines), any status
    found_correct_auto: int = 0
    groups_auto: int = 0
    groups_auto_correct: int = 0
    groups_review: int = 0
    groups_review_correct: int = 0
    noise_total: int = 0
    noise_auto_matched: int = 0
    noise_in_review: int = 0
    by_kind: dict[str, tuple[int, int]] = field(default_factory=dict)  # kind -> (found, total)
    by_tier: dict[str, tuple[int, int, int]] = field(default_factory=dict)  # tier -> (groups, correct, auto)
    report: RunReport | None = None

    @property
    def auto_precision(self) -> float:
        return self.groups_auto_correct / self.groups_auto if self.groups_auto else 1.0

    @property
    def recall(self) -> float:
        return self.found_correct / self.truth_groups

    @property
    def auto_recall(self) -> float:
        return self.found_correct_auto / self.truth_groups

    @property
    def review_rate(self) -> float:
        total = self.groups_auto + self.groups_review
        return self.groups_review / total if total else 0.0


def evaluate(dsn: str, scenario: Scenario | None = None, policy: Policy | None = None) -> Evaluation:
    scenario = scenario or build_scenario()
    loaded = load_scenario(dsn, scenario)
    store = PgStore(dsn)
    try:
        engine = ReconciliationEngine(store, HashingEmbedder(), HeuristicReferee(), policy)
        report = engine.run(loaded.account_id)
    finally:
        store.close()

    bank_by_id = {v: k for k, v in loaded.bank_ids.items()}
    ledger_by_id = {v: k for k, v in loaded.ledger_ids.items()}
    truth = {(frozenset(t.bank), frozenset(t.ledger)): t.kind for t in scenario.truth}
    with psycopg.connect(dsn) as conn:
        rows = conn.execute(
            "SELECT g.id, g.tier, g.status, "
            "  (SELECT array_agg(id) FROM bank_transactions WHERE match_group_id = g.id), "
            "  (SELECT array_agg(id) FROM ledger_entries WHERE match_group_id = g.id) "
            "FROM match_groups g WHERE g.account_id = %s",
            (loaded.account_id,),
        ).fetchall()

    ev = Evaluation(truth_groups=len(scenario.truth), report=report)
    kind_found: Counter[str] = Counter()
    tiers: dict[str, list[int]] = defaultdict(lambda: [0, 0, 0])
    matched_vouchers: dict[str, str] = {}
    for _gid, tier, status, bank_ids, ledger_ids in rows:
        key = (frozenset(bank_by_id[i] for i in bank_ids), frozenset(ledger_by_id[i] for i in ledger_ids))
        correct = key in truth
        auto = status == "auto_matched"
        tiers[tier][0] += 1
        tiers[tier][1] += int(correct)
        tiers[tier][2] += int(auto)
        if auto:
            ev.groups_auto += 1
            ev.groups_auto_correct += int(correct)
        else:
            ev.groups_review += 1
            ev.groups_review_correct += int(correct)
        if correct:
            ev.found_correct += 1
            ev.found_correct_auto += int(auto)
            kind_found[truth[key]] += 1
        for item in key[0] | key[1]:
            matched_vouchers[item] = status
    ev.by_tier = {t: (v[0], v[1], v[2]) for t, v in sorted(tiers.items())}
    totals = Counter(t.kind for t in scenario.truth)
    ev.by_kind = {k: (kind_found[k], n) for k, n in sorted(totals.items())}
    ev.noise_total = len(scenario.noise_kinds)
    for item in scenario.noise_kinds:
        if matched_vouchers.get(item) == "auto_matched":
            ev.noise_auto_matched += 1
        elif item in matched_vouchers:
            ev.noise_in_review += 1
    return ev


def render(ev: Evaluation) -> str:
    from rich.console import Console
    from rich.table import Table

    table = Table(title="Matches by ground-truth kind")
    for col in ("kind", "found exactly", "of", "recall"):
        table.add_column(col, justify="right" if col != "kind" else "left")
    for kind, (found, total) in ev.by_kind.items():
        table.add_row(kind, str(found), str(total), f"{found / total:.0%}")
    tiers = Table(title="Groups by engine tier")
    for col in ("tier", "groups", "correct", "auto-matched"):
        tiers.add_column(col, justify="right" if col != "tier" else "left")
    for tier, (n, ok, auto) in ev.by_tier.items():
        tiers.add_row(tier, str(n), str(ok), str(auto))
    console = Console(record=True, width=100, file=io.StringIO())
    console.print(table)
    console.print(tiers)
    summary: dict[str, Any] = {
        "truth groups": ev.truth_groups,
        "recall (any status)": f"{ev.recall:.1%}",
        "recall (auto-matched only)": f"{ev.auto_recall:.1%}",
        "auto-match precision": f"{ev.auto_precision:.1%}  ({ev.groups_auto_correct}/{ev.groups_auto})",
        "share sent to review": f"{ev.review_rate:.1%}",
        "noise lines wrongly auto-matched": f"{ev.noise_auto_matched} of {ev.noise_total}",
        "noise lines proposed to review": f"{ev.noise_in_review} of {ev.noise_total}",
    }
    for k, v in summary.items():
        console.print(f"{k:36}{v}")
    return console.export_text()


def main() -> None:
    from testcontainers.community.postgres import PostgresContainer

    from reconcile.infrastructure.migrate import migrate

    os.environ.setdefault("TESTCONTAINERS_RYUK_DISABLED", "true")
    with PostgresContainer(
        "pgvector/pgvector:pg16", username="postgres", password="postgres", dbname="reconcile"
    ) as pg:
        dsn = pg.get_connection_url().replace("postgresql+psycopg2://", "postgresql://")
        migrate(dsn)
        print(render(evaluate(dsn)))
