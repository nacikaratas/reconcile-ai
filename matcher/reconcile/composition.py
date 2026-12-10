from __future__ import annotations

from reconcile.application.engine import ReconciliationEngine
from reconcile.application.ports import Embedder, Referee
from reconcile.config import Settings
from reconcile.domain.models import Policy
from reconcile.infrastructure.embedders import HashingEmbedder, OpenAICompatEmbedder
from reconcile.infrastructure.pg_store import PgStore
from reconcile.infrastructure.referees import HeuristicReferee, OpenAICompatReferee


def build_engine(settings: Settings, store: PgStore) -> ReconciliationEngine:
    embedder: Embedder
    referee: Referee
    if settings.llm_mode == "openai":
        key = settings.llm_api_key.get_secret_value()
        embedder = OpenAICompatEmbedder(
            settings.llm_base_url, key, settings.embedding_model, settings.llm_timeout_seconds
        )
        referee = OpenAICompatReferee(settings.llm_base_url, key, settings.llm_model, settings.llm_timeout_seconds)
    else:
        embedder, referee = HashingEmbedder(), HeuristicReferee()
    return ReconciliationEngine(store, embedder, referee, Policy(auto_threshold=settings.auto_threshold))
