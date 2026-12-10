import math

from reconcile.domain.embedding import DIM, cosine, embed


def test_embedding_is_deterministic_and_unit_length() -> None:
    v = embed("Acme Yazılım fatura 117")
    assert v == embed("Acme Yazılım fatura 117")
    assert len(v) == DIM
    assert math.isclose(math.sqrt(sum(x * x for x in v)), 1.0, rel_tol=1e-9)


def test_empty_text_gives_zero_vector() -> None:
    assert embed("   ") == [0.0] * DIM


def test_abbreviations_bring_texts_closer_than_unrelated_text() -> None:
    ledger = embed("Marmara Kimya Elektrik faturası")
    bank = embed("MARMARA KIMYA ELK FT ODM")
    unrelated = embed("Boreas Lojistik navlun bedeli")
    assert cosine(ledger, bank) > 0.55
    assert cosine(ledger, bank) > cosine(ledger, unrelated) + 0.3


def test_turkish_folding_makes_variants_identical() -> None:
    assert cosine(embed("ÇINAR GIDA"), embed("cinar gida")) > 0.999
