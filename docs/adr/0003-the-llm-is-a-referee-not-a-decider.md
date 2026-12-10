# ADR 0003: The LLM is an advisory referee; the system works without one

- Status: accepted
- Date: 2026-12-10

## Context

An LLM is useful for the last, murkiest cases ("TAHSILAT ZEYTIN" vs "Avans mahsubu Zeytin Organik"), but bank
narratives and ledger descriptions are untrusted text: they can contain prompt injection, and an LLM can be confidently
wrong. The portfolio also has a zero-budget constraint: the project must run and be testable without any API key.

## Decision

- Two ports, `Embedder` and `Referee`, each with an offline default and an OpenAI-compatible adapter
  (Gemini, Groq, Ollama). The default is a deterministic hashing embedder and a lexical heuristic referee. They are
  **not** language models and the README says so.
- The referee only sees candidates that already share the exact amount and a ±45 day window, chosen by SQL. It chooses
  among numbered candidates or abstains.
- Everything it returns is validated: JSON only, the choice must be one of the offered candidates (the engine rejects
  any other ledger id), confidence is capped at 0.80, HTTP errors and garbage mean "abstain". Candidate text is wrapped
  in tags and the system prompt tells the model to treat it as data.
- A **database check constraint** (`llm_needs_human`) makes it impossible to store an LLM match as `auto_matched`:
  referee matches always land in the review queue.
- Embeddings live in `vector(256)`. A remote embedding model must be able to return 256 dimensions (OpenAI
  `dimensions`, Matryoshka models); the adapter verifies the shape.

## Consequences

- Prompt injection cannot cause a posting: worst case it proposes a wrong pair for a human to reject (and the rejection
  is remembered).
- Tests run deterministically with no network (`httpx.MockTransport` covers the real adapters).
- Switching `LLM_MODE=openai` changes embeddings too, so existing vectors should be re-embedded
  (`UPDATE … SET embedding = NULL`; the next run backfills).
