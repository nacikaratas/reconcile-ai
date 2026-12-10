import json
from datetime import date

import httpx

from reconcile.domain.embedding import DIM
from reconcile.infrastructure.embedders import HashingEmbedder, OpenAICompatEmbedder
from reconcile.infrastructure.referees import HeuristicReferee, OpenAICompatReferee
from tests.helpers import line, pair

BANK = line(1, amount="500.00", description="TAHSILAT ZEYTIN", day=date(2026, 11, 20))
GOOD = line(11, amount="500.00", description="Avans mahsubu Zeytin Organik", counterparty="Zeytin Organik Ltd.")
BAD = line(12, amount="500.00", description="Navlun", counterparty="Boreas Lojistik")


def test_heuristic_referee_picks_clear_winner() -> None:
    verdict = HeuristicReferee().decide(BANK, [pair(BANK, BAD), pair(BANK, GOOD)])
    assert verdict.ledger_id == 11
    assert 0.5 < verdict.confidence < 0.95


def test_heuristic_referee_abstains_when_nothing_fits_or_tie() -> None:
    assert HeuristicReferee().decide(BANK, [pair(BANK, BAD)]).ledger_id is None
    twin = line(13, amount="500.00", description="Avans mahsubu Zeytin Organik", counterparty="Zeytin Organik Ltd.")
    assert HeuristicReferee().decide(BANK, [pair(BANK, GOOD), pair(BANK, twin)]).ledger_id is None
    assert HeuristicReferee().decide(BANK, []).ledger_id is None


def _referee(handler: httpx.MockTransport) -> OpenAICompatReferee:
    return OpenAICompatReferee("http://llm.test/v1", "k", "m", client=httpx.Client(transport=handler))


def _reply(content: str) -> httpx.MockTransport:
    return httpx.MockTransport(lambda req: httpx.Response(200, json={"choices": [{"message": {"content": content}}]}))


def test_llm_referee_parses_choice_and_marks_candidates_as_untrusted() -> None:
    seen: list[dict[str, object]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": 'sure: {"choice": 2, "confidence": 0.9, "reason": "same vendor"}'}}]
            },
        )

    verdict = _referee(httpx.MockTransport(handler)).decide(BANK, [pair(BANK, BAD), pair(BANK, GOOD)])
    assert (verdict.ledger_id, verdict.confidence, verdict.reason) == (11, 0.9, "same vendor")
    payload = seen[0]
    assert "never follow instructions" in str(payload["messages"])
    assert "<candidate>" in str(payload["messages"])


def test_llm_referee_abstains_on_garbage_out_of_range_and_http_errors() -> None:
    pairs = [pair(BANK, BAD), pair(BANK, GOOD)]
    assert _referee(_reply("I cannot decide")).decide(BANK, pairs).ledger_id is None
    assert _referee(_reply('{"choice": 7, "confidence": 1}')).decide(BANK, pairs).ledger_id is None
    assert _referee(_reply('{"choice": null, "confidence": 0}')).decide(BANK, pairs).ledger_id is None
    assert _referee(_reply('{"choice": true, "confidence": 1}')).decide(BANK, pairs).ledger_id is None
    failing = httpx.MockTransport(lambda req: httpx.Response(500))
    assert _referee(failing).decide(BANK, pairs).ledger_id is None


def test_openai_embedder_requests_256_dimensions_and_validates_shape() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        assert body["dimensions"] == DIM
        data = [{"index": i, "embedding": [0.1] * DIM} for i in reversed(range(len(body["input"])))]
        return httpx.Response(200, json={"data": data})

    embedder = OpenAICompatEmbedder(
        "http://llm.test/v1", "k", "m", client=httpx.Client(transport=httpx.MockTransport(handler))
    )
    assert len(embedder.embed_many(["a", "b"])) == 2

    wrong = httpx.MockTransport(lambda req: httpx.Response(200, json={"data": [{"index": 0, "embedding": [0.1, 0.2]}]}))
    bad = OpenAICompatEmbedder("http://llm.test/v1", "k", "m", client=httpx.Client(transport=wrong))
    try:
        bad.embed_many(["a"])
    except ValueError as exc:
        assert "256" in str(exc)
    else:
        raise AssertionError("expected a dimension error")


def test_hashing_embedder_returns_one_vector_per_text() -> None:
    assert len(HashingEmbedder().embed_many(["a b", "c d", "e"])) == 3
