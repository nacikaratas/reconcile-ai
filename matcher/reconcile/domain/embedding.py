"""Deterministic offline text embedder: signed feature hashing of character trigrams, word unigrams and a small
abbreviation lexicon, L2-normalised to ``DIM`` dimensions. It needs no model or key and gives cosine similarity that
rewards shared sub-words and known abbreviations ("FT" ~ "fatura"). A real model plugs in through the same port."""

from __future__ import annotations

import math
import zlib
from collections.abc import Sequence

from reconcile.domain.text import norm_text

DIM = 256  # must equal the vector(256) columns

WORD_WEIGHT = 2.0
TRIGRAM_WEIGHT = 1.0

# Bank narratives abbreviate aggressively; expanding them is what lets "ELK FT" land near "elektrik faturasi".
LEXICON: dict[str, tuple[str, ...]] = {
    "ft": ("fatura", "invoice"), "fat": ("fatura", "invoice"), "inv": ("fatura", "invoice"), "invoice": ("fatura",),
    "fatura": ("invoice",), "faturasi": ("fatura", "invoice"), "odm": ("odeme", "payment"), "odeme": ("payment",),
    "odemesi": ("odeme", "payment"), "pmt": ("odeme", "payment"), "payment": ("odeme",), "elk": ("elektrik", "electricity"),
    "elektrik": ("electricity",), "electricity": ("elektrik",), "kira": ("rent",), "rent": ("kira",), "maas": ("salary",),
    "salary": ("maas",), "kdv": ("vat",), "vat": ("kdv",), "hvl": ("havale", "transfer"), "havale": ("transfer",),
    "transfer": ("havale",), "abn": ("abonelik", "subscription"), "abonelik": ("subscription",),
    "subscription": ("abonelik",), "ltd": (), "sti": (), "san": (), "tic": (), "as": (),
}  # fmt: skip


def _bucket(feature: str) -> tuple[int, float]:
    h = zlib.crc32(feature.encode("utf-8"))
    return h % DIM, 1.0 if (h >> 16) & 1 else -1.0


def embed(text: str) -> list[float]:
    words = norm_text(text).split()
    vec = [0.0] * DIM

    def add(feature: str, weight: float) -> None:
        index, sign = _bucket(feature)
        vec[index] += sign * weight

    for word in words:
        add(f"w:{word}", WORD_WEIGHT)
        for expanded in LEXICON.get(word, ()):
            add(f"w:{expanded}", WORD_WEIGHT)
        padded = f"  {word} "
        for i in range(len(padded) - 2):
            add(f"t:{padded[i : i + 3]}", TRIGRAM_WEIGHT)
    norm = math.sqrt(sum(x * x for x in vec))
    return [x / norm for x in vec] if norm else vec


def cosine(a: Sequence[float], b: Sequence[float]) -> float:
    return sum(x * y for x, y in zip(a, b, strict=True))
