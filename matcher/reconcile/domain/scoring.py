"""Pure scoring and selection functions used by the tiers. No I/O."""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from itertools import combinations

from reconcile.domain.models import Line, Pair, Policy
from reconcile.domain.text import text_score


def date_proximity(days: int, window: int) -> float:
    """1.0 on the same day, linearly down to 0.0 at the window edge."""
    return max(0.0, 1.0 - days / window) if window > 0 else (1.0 if days == 0 else 0.0)


AMOUNT_WEIGHT = 0.35  # the amount already matched exactly to get here
TEXT_WEIGHT = 0.45
DATE_WEIGHT = 0.20


def fuzzy_score(pair: Pair, window: int) -> float:
    """Amount is equal by construction; text carries the decision, date proximity breaks ties."""
    text = text_score(pair.bank.text, pair.ledger.text)
    return AMOUNT_WEIGHT + TEXT_WEIGHT * text + DATE_WEIGHT * date_proximity(pair.days_apart, window)


@dataclass(frozen=True, slots=True)
class Scored:
    pair: Pair
    score: float


def unique_pairs(pairs: Iterable[Pair]) -> list[Pair]:
    """Pairs whose bank line and ledger entry have no other candidate at all (degree 1 on both sides)."""
    items = list(pairs)
    bank_degree = Counter(p.bank.id for p in items)
    ledger_degree = Counter(p.ledger.id for p in items)
    return [p for p in items if bank_degree[p.bank.id] == 1 and ledger_degree[p.ledger.id] == 1]


def select_confident(scored: Sequence[Scored], min_score: float, margin: float) -> list[Scored]:
    """Greedy one-to-one assignment, best first, that refuses to guess.

    A pair is taken only if it clears ``min_score`` and beats every *other* candidate of either of its two lines by
    ``margin``. Two near-identical candidates (three monthly subscriptions of the same amount) therefore stay
    unassigned for the next tier instead of being matched arbitrarily.
    """
    by_bank: dict[int, list[float]] = {}
    by_ledger: dict[int, list[float]] = {}
    for s in scored:
        by_bank.setdefault(s.pair.bank.id, []).append(s.score)
        by_ledger.setdefault(s.pair.ledger.id, []).append(s.score)

    def runner_up(scores: list[float], own: float) -> float:
        others = sorted(scores, reverse=True)
        others.remove(own)
        return others[0] if others else 0.0

    taken_bank: set[int] = set()
    taken_ledger: set[int] = set()
    chosen: list[Scored] = []
    for s in sorted(scored, key=lambda x: (-x.score, x.pair.bank.id, x.pair.ledger.id)):
        if s.score < min_score or s.pair.bank.id in taken_bank or s.pair.ledger.id in taken_ledger:
            continue
        rival = max(runner_up(by_bank[s.pair.bank.id], s.score), runner_up(by_ledger[s.pair.ledger.id], s.score))
        if s.score - rival < margin:
            continue
        taken_bank.add(s.pair.bank.id)
        taken_ledger.add(s.pair.ledger.id)
        chosen.append(s)
    return chosen


@dataclass(frozen=True, slots=True)
class SplitCandidate:
    line: Line
    relevance: float


@dataclass(frozen=True, slots=True)
class SplitSolution:
    members: tuple[SplitCandidate, ...]
    mean_relevance: float


def find_splits(
    target_minor: int, candidates: Sequence[SplitCandidate], policy: Policy, shared_reference: bool
) -> list[SplitSolution]:
    """All subsets of 2..max_parts candidates whose exact amounts sum to ``target_minor``, best relevance first.

    ``shared_reference`` waives the relevance floor when the reference key already ties the lines together.
    """
    usable = [c for c in candidates if shared_reference or c.relevance >= policy.split_min_relevance]
    usable = usable[: policy.split_pool_size]
    solutions: list[SplitSolution] = []
    for size in range(2, policy.split_max_parts + 1):
        for combo in combinations(usable, size):
            if sum(c.line.minor for c in combo) == target_minor:
                solutions.append(SplitSolution(combo, sum(c.relevance for c in combo) / size))
    solutions.sort(key=lambda s: (-s.mean_relevance, len(s.members), [c.line.id for c in s.members]))
    return solutions


def split_confidence(best: SplitSolution, rivals: Sequence[SplitSolution], shared_reference: bool) -> float:
    """0.55 floor for 'amounts add up exactly', up to 0.90 with strong text; reference sharing adds, rivals subtract."""
    confidence = 0.55 + 0.35 * best.mean_relevance
    if shared_reference:
        confidence += 0.10
    if any(r.mean_relevance >= best.mean_relevance - 0.05 for r in rivals):
        confidence -= 0.20  # a second, equally plausible way to make the sum: a human must choose
    return round(min(max(confidence, 0.0), 0.99), 3)
