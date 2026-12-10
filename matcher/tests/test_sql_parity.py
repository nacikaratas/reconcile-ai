"""SQL candidate retrieval and Python scoring must agree on normalisation and trigram similarity."""

from __future__ import annotations

import psycopg
import pytest

from reconcile.domain.text import norm_key, norm_text, similarity

pytestmark = pytest.mark.integration

SAMPLES = [
    "ÇINAR Gıda  San. Tic. A.Ş.",
    "İSTANBUL-Şişli / ÖĞRENCİ",
    "HAVALE ACME YAZILIM 2026-117 FATURA ODEMESI",
    "inv-2024/001",
    "  ",
    "Ünal & Oğul Ltd.Şti.",
    "ığüşöç IĞÜŞÖÇ",
]


def test_norm_text_and_norm_key_match_sql_functions(dsn: str) -> None:
    with psycopg.connect(dsn) as conn:
        for sample in SAMPLES:
            sql_text, sql_key = conn.execute("SELECT norm_text(%s), norm_key(%s)", (sample, sample)).fetchone()  # type: ignore[misc]
            assert sql_text == norm_text(sample), sample
            assert sql_key == norm_key(sample), sample


def test_similarity_matches_pg_trgm(dsn: str) -> None:
    pairs = [
        ("acme yazilim", "acme yazilm"),
        ("havale acme yazilim 117", "acme yazilim 117"),
        ("boreas lojistik", "acme yazilim"),
        ("elk ft odm", "elektrik faturasi"),
        ("a", "a b c"),
    ]
    with psycopg.connect(dsn) as conn:
        for a, b in pairs:
            (sql,) = conn.execute("SELECT similarity(%s, %s)", (a, b)).fetchone()  # type: ignore[misc]
            assert abs(float(sql) - similarity(a, b)) < 1e-6, (a, b)
