from __future__ import annotations

from collections.abc import Sequence

import httpx

from reconcile.domain.embedding import DIM, embed


class HashingEmbedder:
    """Offline default: deterministic, free, no key."""

    def embed_many(self, texts: Sequence[str]) -> list[list[float]]:
        return [embed(t) for t in texts]


class OpenAICompatEmbedder:
    """Any OpenAI-compatible /embeddings endpoint (OpenAI, Gemini, Ollama). The model must be able to return ``DIM``
    dimensions (OpenAI ``dimensions`` parameter / Matryoshka models) because the column is vector(256)."""

    def __init__(
        self, base_url: str, api_key: str, model: str, timeout: float = 60.0, client: httpx.Client | None = None
    ) -> None:
        self._url = base_url.rstrip("/") + "/embeddings"
        self._model = model
        self._client = client or httpx.Client(timeout=timeout, headers={"Authorization": f"Bearer {api_key}"})

    def embed_many(self, texts: Sequence[str]) -> list[list[float]]:
        response = self._client.post(self._url, json={"model": self._model, "input": list(texts), "dimensions": DIM})
        response.raise_for_status()
        data = sorted(response.json()["data"], key=lambda item: item["index"])
        vectors = [[float(x) for x in item["embedding"]] for item in data]
        if len(vectors) != len(texts) or any(len(v) != DIM for v in vectors):
            raise ValueError(f"embedding endpoint must return {DIM}-dimensional vectors for every input")
        return vectors
