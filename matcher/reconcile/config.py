from __future__ import annotations

from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Typed, validated environment; the process fails fast on a bad value."""

    model_config = SettingsConfigDict(env_prefix="", extra="ignore")

    database_url: str = "postgresql://postgres:postgres@localhost:5434/reconcile"
    # offline: hashing embedder + heuristic referee (no key). openai: any OpenAI-compatible endpoint.
    llm_mode: Literal["offline", "openai"] = "offline"
    llm_base_url: str = "https://generativelanguage.googleapis.com/v1beta/openai"
    llm_api_key: SecretStr = SecretStr("")
    llm_model: str = "gemini-2.0-flash"
    embedding_model: str = "text-embedding-004"
    llm_timeout_seconds: float = Field(default=60.0, gt=0)
    auto_threshold: float = Field(default=0.85, ge=0.5, le=1.0)
