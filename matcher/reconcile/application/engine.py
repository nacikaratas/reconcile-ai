"""The tiered reconciliation engine. Cheap, high-precision tiers run first and claim their matches; each later tier
only ever sees what is still unmatched. Every tier is: candidate query (SQL, indexed) -> pure scoring -> persist."""

from __future__ import annotations

import logging
from collections import defaultdict
from dataclasses import dataclass, field

from reconcile.application.ports import Embedder, Referee, SplitQuery, Store
from reconcile.domain.models import GroupStatus, Pair, Policy, Proposal, Tier
from reconcile.domain.scoring import (
    Scored,
    SplitCandidate,
    date_proximity,
    find_splits,
    fuzzy_score,
    select_confident,
    split_confidence,
    unique_pairs,
)
from reconcile.domain.text import text_score

log = logging.getLogger(__name__)

# amount_date confidence: the amount+window evidence is a floor; date proximity and any textual corroboration add up
AD_BASE, AD_DATE, AD_TEXT = 0.62, 0.18, 0.20
EMBED_COSINE_WEIGHT, EMBED_DATE_WEIGHT = 0.7, 0.3
EMBED_MAX_CONFIDENCE = 0.95


class RunBusyError(Exception):
    """Another run holds this account's lock."""


@dataclass(slots=True)
class TierReport:
    tier: Tier
    proposed: int = 0
    auto_matched: int = 0
    pending_review: int = 0
    skipped: int = 0  # lost a race with another writer or refused by the database


@dataclass(slots=True)
class RunReport:
    run_id: int
    embedded: int
    tiers: list[TierReport] = field(default_factory=list)
    unmatched_bank: int = 0
    unmatched_ledger: int = 0


class ReconciliationEngine:
    def __init__(self, store: Store, embedder: Embedder, referee: Referee, policy: Policy | None = None) -> None:
        self._store = store
        self._embedder = embedder
        self._referee = referee
        self._policy = policy or Policy()

    def run(self, account_id: int) -> RunReport:
        with self._store.try_lock(account_id) as acquired:
            if not acquired:
                raise RunBusyError(f"a reconciliation is already running for account {account_id}")
            run_id = self._store.start_run(account_id)
            report = RunReport(run_id=run_id, embedded=self._store.backfill_embeddings(account_id, self._embedder))
            for tier_fn in (self._exact, self._amount_date, self._fuzzy, self._split, self._embedding, self._llm):
                tier_report = tier_fn(run_id, account_id)
                report.tiers.append(tier_report)
            left = self._store.count_unmatched(account_id)
            report.unmatched_bank, report.unmatched_ledger = left.bank, left.ledger
            self._store.finish_run(run_id, _stats(report))
            return report

    # -- helpers -----------------------------------------------------------------------------------------------------
    def _commit(self, run_id: int, account_id: int, report: TierReport, proposal: Proposal) -> bool:
        report.proposed += 1
        if self._store.persist(run_id, account_id, proposal) is None:
            report.skipped += 1
            return False
        if proposal.status is GroupStatus.AUTO_MATCHED:
            report.auto_matched += 1
        else:
            report.pending_review += 1
        return True

    def _status(self, confidence: float) -> GroupStatus:
        return GroupStatus.AUTO_MATCHED if confidence >= self._policy.auto_threshold else GroupStatus.PENDING_REVIEW

    # -- tier 1: same reference, same amount ------------------------------------------------------------------------
    def _exact(self, run_id: int, account_id: int) -> TierReport:
        report = TierReport(Tier.EXACT)
        for pair in unique_pairs(self._store.reference_pairs(account_id)):
            why = (
                f"same amount {pair.bank.amount:.2f} {pair.bank.currency} and same reference {pair.bank.reference_key}"
            )
            proposal = Proposal(Tier.EXACT, (pair.bank.id,), (pair.ledger.id,), 1.0, GroupStatus.AUTO_MATCHED, why)
            self._commit(run_id, account_id, report, proposal)
        return report

    # -- tier 2: same amount, booked within a few days, nobody else qualifies --------------------------------------
    def _amount_date(self, run_id: int, account_id: int) -> TierReport:
        report = TierReport(Tier.AMOUNT_DATE)
        window = self._policy.amount_date_window_days
        for pair in unique_pairs(self._store.amount_pairs(account_id, window)):
            text = text_score(pair.bank.text, pair.ledger.text)
            confidence = round(
                AD_BASE + AD_DATE * date_proximity(pair.days_apart, window) + AD_TEXT * min(1.0, 2 * text), 3
            )
            why = (
                f"same amount {pair.bank.amount:.2f} {pair.bank.currency}, {pair.days_apart} day(s) apart, "
                f"the only candidate on both sides; text agreement {text:.2f}"
            )
            proposal = Proposal(
                Tier.AMOUNT_DATE, (pair.bank.id,), (pair.ledger.id,), confidence, self._status(confidence), why
            )
            self._commit(run_id, account_id, report, proposal)
        return report

    # -- tier 3: same amount, wider window, several candidates: text decides ---------------------------------------
    def _fuzzy(self, run_id: int, account_id: int) -> TierReport:
        report = TierReport(Tier.FUZZY)
        window = self._policy.fuzzy_window_days
        scored = [Scored(p, fuzzy_score(p, window)) for p in self._store.amount_pairs(account_id, window)]
        for s in select_confident(scored, self._policy.fuzzy_min_score, self._policy.fuzzy_margin):
            confidence = round(min(s.score, 0.99), 3)
            why = (
                f"same amount {s.pair.bank.amount:.2f} {s.pair.bank.currency}, {s.pair.days_apart} day(s) apart, "
                f"narrative similarity {text_score(s.pair.bank.text, s.pair.ledger.text):.2f}"
            )
            proposal = Proposal(
                Tier.FUZZY, (s.pair.bank.id,), (s.pair.ledger.id,), confidence, self._status(confidence), why
            )
            self._commit(run_id, account_id, report, proposal)
        return report

    # -- tier 4: one payment settles several entries (or the reverse) ---------------------------------------------
    def _split(self, run_id: int, account_id: int) -> TierReport:
        report = TierReport(Tier.SPLIT)
        proposals: list[tuple[SplitQuery, Proposal]] = []
        for query in self._store.split_queries(
            account_id, self._policy.split_window_days, self._policy.split_pool_size
        ):
            shared = any(c.reference_key and c.reference_key == query.anchor.reference_key for c, _ in query.candidates)
            candidates = [SplitCandidate(c, rel) for c, rel in query.candidates]
            solutions = find_splits(query.anchor.minor, candidates, self._policy, shared)
            if not solutions:
                continue
            best, rivals = solutions[0], solutions[1:]
            confidence = split_confidence(best, rivals, shared)
            members = tuple(sorted(c.line.id for c in best.members))
            side = "bank line" if query.anchor_is_bank else "ledger entry"
            why = (
                f"one {side} of {query.anchor.amount:.2f} {query.anchor.currency} equals the sum of {len(members)} "
                f"entries on the other side (mean text relevance {best.mean_relevance:.2f}"
                f"{', shared reference' if shared else ''}); {len(rivals)} alternative combination(s)"
            )
            bank_ids, ledger_ids = (
                ((query.anchor.id,), members) if query.anchor_is_bank else (members, (query.anchor.id,))
            )
            proposals.append(
                (query, Proposal(Tier.SPLIT, bank_ids, ledger_ids, confidence, self._status(confidence), why))
            )
        used_bank: set[int] = set()
        used_ledger: set[int] = set()
        for _, proposal in sorted(proposals, key=lambda qp: -qp[1].confidence):
            if used_bank & set(proposal.bank_ids) or used_ledger & set(proposal.ledger_ids):
                continue  # an earlier (more confident) split already consumed one of these lines
            if self._commit(run_id, account_id, report, proposal):
                used_bank.update(proposal.bank_ids)
                used_ledger.update(proposal.ledger_ids)
        return report

    # -- tier 5: nearest neighbours in embedding space, same amount ------------------------------------------------
    def _embedding(self, run_id: int, account_id: int) -> TierReport:
        report = TierReport(Tier.EMBEDDING)
        p = self._policy
        pairs = [
            pr
            for pr in self._store.neighbour_pairs(account_id, p.embedding_window_days, p.embedding_neighbours)
            if pr.cosine is not None and pr.cosine >= p.embedding_min_cosine
        ]
        scored = [
            Scored(
                pr,
                EMBED_COSINE_WEIGHT * (pr.cosine or 0.0)
                + EMBED_DATE_WEIGHT * date_proximity(pr.days_apart, p.embedding_window_days),
            )
            for pr in pairs
        ]
        for s in select_confident(scored, EMBED_COSINE_WEIGHT * p.embedding_min_cosine, p.embedding_margin):
            confidence = round(min(s.score, EMBED_MAX_CONFIDENCE), 3)
            why = (
                f"same amount {s.pair.bank.amount:.2f} {s.pair.bank.currency}, {s.pair.days_apart} day(s) apart, "
                f"embedding cosine similarity {s.pair.cosine:.2f}"
            )
            proposal = Proposal(
                Tier.EMBEDDING, (s.pair.bank.id,), (s.pair.ledger.id,), confidence, self._status(confidence), why
            )
            self._commit(run_id, account_id, report, proposal)
        return report

    # -- tier 6: the referee reads what is left; its answers always go to a human -----------------------------------
    def _llm(self, run_id: int, account_id: int) -> TierReport:
        report = TierReport(Tier.LLM)
        p = self._policy
        by_bank: dict[int, list[Pair]] = defaultdict(list)
        for pair in self._store.neighbour_pairs(account_id, p.llm_window_days, p.llm_candidates):
            by_bank[pair.bank.id].append(pair)
        taken: set[int] = set()
        for calls, (_, pairs) in enumerate(sorted(by_bank.items())):
            if calls >= p.llm_max_calls:
                break
            open_pairs = [pr for pr in pairs if pr.ledger.id not in taken]
            if not open_pairs:
                continue
            verdict = self._referee.decide(open_pairs[0].bank, open_pairs)
            if verdict.ledger_id is None or verdict.ledger_id not in {pr.ledger.id for pr in open_pairs}:
                continue
            confidence = round(min(max(verdict.confidence, 0.0), p.llm_max_confidence), 3)
            proposal = Proposal(
                Tier.LLM,
                (open_pairs[0].bank.id,),
                (verdict.ledger_id,),
                confidence,
                GroupStatus.PENDING_REVIEW,
                f"referee: {verdict.reason}",
            )
            if self._commit(run_id, account_id, report, proposal):
                taken.add(verdict.ledger_id)
        return report


def _stats(report: RunReport) -> dict[str, object]:
    return {
        "embedded": report.embedded,
        "tiers": {
            t.tier.value: {
                "proposed": t.proposed,
                "auto_matched": t.auto_matched,
                "pending_review": t.pending_review,
                "skipped": t.skipped,
            }
            for t in report.tiers
        },
        "unmatched_bank": report.unmatched_bank,
        "unmatched_ledger": report.unmatched_ledger,
    }
