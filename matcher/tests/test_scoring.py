from datetime import date

from reconcile.domain.models import Policy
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
from tests.helpers import line, pair


def test_date_proximity_is_linear() -> None:
    assert date_proximity(0, 10) == 1.0
    assert date_proximity(5, 10) == 0.5
    assert date_proximity(10, 10) == 0.0
    assert date_proximity(30, 10) == 0.0
    assert date_proximity(0, 0) == 1.0
    assert date_proximity(1, 0) == 0.0


def test_unique_pairs_drops_anything_with_a_rival() -> None:
    b1, b2, b3 = line(1), line(2), line(3)
    l1, l2, l3 = line(11), line(12), line(13)
    pairs = [pair(b1, l1), pair(b2, l2), pair(b2, l3), pair(b3, l3)]
    assert unique_pairs(pairs) == [pair(b1, l1)]


def test_fuzzy_score_rewards_text_and_closeness() -> None:
    bank = line(1, counterparty="Acme Yazilim", description="HAVALE ACME YAZILIM 117")
    same = line(11, counterparty="Acme Yazilim", description="Acme Yazilim 117")
    other = line(12, counterparty="Boreas Lojistik", description="Navlun")
    assert fuzzy_score(pair(bank, same), 10) > 0.85
    assert fuzzy_score(pair(bank, other), 10) < 0.6
    far = line(13, counterparty="Acme Yazilim", description="Acme Yazilim 117", day=date(2026, 11, 20))
    assert fuzzy_score(pair(bank, far), 10) < fuzzy_score(pair(bank, same), 10)


def test_select_confident_refuses_to_guess_between_equals() -> None:
    b1, b2 = line(1), line(2)
    l1, l2 = line(11), line(12)
    tie = [Scored(pair(b1, l1), 0.9), Scored(pair(b1, l2), 0.9), Scored(pair(b2, l1), 0.9), Scored(pair(b2, l2), 0.9)]
    assert select_confident(tie, 0.6, 0.08) == []


def test_select_confident_takes_a_clear_winner_and_is_one_to_one() -> None:
    b1, b2 = line(1), line(2)
    l1, l2 = line(11), line(12)
    scored = [
        Scored(pair(b1, l1), 0.95),
        Scored(pair(b1, l2), 0.55),
        Scored(pair(b2, l2), 0.9),
        Scored(pair(b2, l1), 0.5),
    ]
    chosen = select_confident(scored, 0.6, 0.08)
    assert [(s.pair.bank.id, s.pair.ledger.id) for s in chosen] == [(1, 11), (2, 12)]


def test_select_confident_respects_min_score() -> None:
    assert select_confident([Scored(pair(line(1), line(11)), 0.5)], 0.6, 0.0) == []


def test_find_splits_finds_exact_sums_only() -> None:
    parts = [
        SplitCandidate(line(i, amount=a), 0.9) for i, a in [(1, "400.00"), (2, "600.00"), (3, "250.50"), (4, "249.50")]
    ]
    found = find_splits(1_000_0000, parts, Policy(), shared_reference=False)
    sums = {tuple(sorted(c.line.id for c in s.members)) for s in found}
    assert sums == {(1, 2)}
    assert all(sum(c.line.minor for c in s.members) == 1_000_0000 for s in found)


def test_find_splits_enforces_relevance_floor_unless_reference_is_shared() -> None:
    weak = [SplitCandidate(line(1, amount="400.00"), 0.1), SplitCandidate(line(2, amount="600.00"), 0.1)]
    assert find_splits(1_000_0000, weak, Policy(), shared_reference=False) == []
    assert len(find_splits(1_000_0000, weak, Policy(), shared_reference=True)) == 1


def test_find_splits_has_no_float_drift() -> None:
    cents = [SplitCandidate(line(i, amount=a), 0.9) for i, a in [(1, "0.10"), (2, "0.20")]]
    assert len(find_splits(3000, cents, Policy(), shared_reference=False)) == 1  # 0.10 + 0.20 == 0.30 exactly


def test_split_confidence_drops_when_a_rival_exists() -> None:
    cands = [SplitCandidate(line(i, amount="500.00"), 0.8) for i in (1, 2, 3)]
    sols = find_splits(1_000_0000, cands, Policy(), shared_reference=False)
    assert len(sols) == 3  # any two of three equal parts
    alone = split_confidence(sols[0], [], False)
    contested = split_confidence(sols[0], sols[1:], False)
    assert contested == round(alone - 0.2, 3)
    assert split_confidence(sols[0], [], True) > alone
