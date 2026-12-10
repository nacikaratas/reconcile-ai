"""Text normalisation and trigram similarity, byte-for-byte compatible with the SQL ``norm_text()`` function and the
``pg_trgm`` extension (integration tests assert the parity), so SQL candidate retrieval and Python scoring agree."""

from __future__ import annotations

import re

_TR_FROM = "İIıŞşĞğÜüÖöÇç"
_TR_TO = "iiissgguuoocc"
_TRANSLATE = str.maketrans(_TR_FROM, _TR_TO)
_NON_ALNUM = re.compile(r"[^a-z0-9]+")

# Words that carry no identity in a bank narrative (TR + EN). Dropped from token overlap only.
STOPWORDS = frozenset(
    {
        "odeme", "odemesi", "fatura", "faturasi", "havale", "eft", "fast", "gelen", "giden", "ref", "no", "nolu",
        "payment", "invoice", "inv", "transfer", "for", "the", "and", "ltd", "sti", "as", "a", "s", "san", "tic",
    }
)  # fmt: skip


def norm_text(value: str) -> str:
    """Lower-cased ASCII words separated by single spaces (Turkish letters folded)."""
    return _NON_ALNUM.sub(" ", value.translate(_TRANSLATE).lower()).strip()


def norm_key(value: str) -> str:
    """Upper-cased alphanumerics only: ``INV-2024/001`` == ``inv 2024 001``."""
    return norm_text(value).replace(" ", "").upper()


def trigrams(normalised: str) -> frozenset[str]:
    """pg_trgm's set: each word padded with two leading and one trailing space."""
    grams: set[str] = set()
    for word in normalised.split():
        padded = f"  {word} "
        grams.update(padded[i : i + 3] for i in range(len(padded) - 2))
    return frozenset(grams)


def similarity(a: str, b: str) -> float:
    """Jaccard similarity of trigram sets, as ``pg_trgm.similarity``. Inputs must already be normalised."""
    ga, gb = trigrams(a), trigrams(b)
    if not ga or not gb:
        return 0.0
    return len(ga & gb) / len(ga | gb)


def content_tokens(normalised: str) -> frozenset[str]:
    return frozenset(t for t in normalised.split() if t not in STOPWORDS and (len(t) > 1 or t.isdigit()))


def token_overlap(a: str, b: str) -> float:
    """Overlap coefficient of content tokens: robust when one side is a long bank narrative."""
    ta, tb = content_tokens(a), content_tokens(b)
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / min(len(ta), len(tb))


def text_score(a: str, b: str) -> float:
    """Blend of trigram similarity (typos, inflections) and token overlap (long vs short narratives)."""
    return 0.5 * similarity(a, b) + 0.5 * token_overlap(a, b)
