from reconcile.domain.text import content_tokens, norm_key, norm_text, similarity, text_score, token_overlap, trigrams


def test_norm_text_folds_turkish_letters_and_punctuation() -> None:
    assert norm_text("ÇINAR Gıda  San. Tic. A.Ş.") == "cinar gida san tic a s"
    assert norm_text("İSTANBUL-Şişli / ÖĞRENCİ") == "istanbul sisli ogrenci"


def test_norm_key_ignores_case_and_separators() -> None:
    assert norm_key("INV-2024/001") == norm_key("inv 2024 001") == "INV2024001"
    assert norm_key("") == ""


def test_trigrams_follow_pg_trgm_padding() -> None:
    assert trigrams("hello") == {"  h", " he", "hel", "ell", "llo", "lo "}
    assert trigrams("") == frozenset()


def test_similarity_bounds_and_symmetry() -> None:
    assert similarity("acme yazilim", "acme yazilim") == 1.0
    assert similarity("acme", "") == 0.0
    assert similarity("acme yazilim", "boreas lojistik") < 0.1
    assert similarity("acme yazilim", "acme yazilm") == similarity("acme yazilm", "acme yazilim")
    assert 0.5 < similarity("acme yazilim", "acme yazilm") < 1.0  # a typo still scores high


def test_token_overlap_ignores_stopwords_and_rewards_containment() -> None:
    assert content_tokens("havale acme yazilim fatura 2026") == {"acme", "yazilim", "2026"}
    # a short ledger memo fully contained in a long bank narrative scores 1.0
    assert token_overlap("havale acme yazilim 117 fatura odemesi", "acme yazilim 117") == 1.0
    assert token_overlap("acme", "boreas") == 0.0
    assert token_overlap("", "acme") == 0.0


def test_text_score_blends_both_signals() -> None:
    assert text_score("acme yazilim 117", "acme yazilim 117") == 1.0
    assert text_score("acme yazilim", "boreas lojistik") < 0.1
