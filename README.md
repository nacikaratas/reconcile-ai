# reconcile-ai

[![CI](https://github.com/nacikaratas/reconcile-ai/actions/workflows/ci.yml/badge.svg)](https://github.com/nacikaratas/reconcile-ai/actions/workflows/ci.yml)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16%20%2B%20pgvector%20%2B%20pg__trgm-336791)
![NestJS](https://img.shields.io/badge/NestJS-11-e0234e)
![FastAPI](https://img.shields.io/badge/FastAPI-matcher-009688)
![Next.js](https://img.shields.io/badge/Next.js-15-black)
![tests](https://img.shields.io/badge/tests-127%20passing-brightgreen)
![license](https://img.shields.io/badge/license-MIT-blue)

**Bank reconciliation that matches statement lines to ledger entries in tiers, from certain to merely plausible, refuses to guess, and queues everything doubtful for a human.**
It imports CSV and ISO 20022 **camt.053**, handles 1-1, **1-N and N-1** matches, and the database itself refuses any match that does not balance to the cent.

> Day 10 of the *15 days / 15 projects* series: a Fintech/ERP backend portfolio where every project is one piece of the finance stack of an imaginary company (*Ledgerline*).

![After a run: what each tier contributed, and the review queue](docs/screenshots/02-after-run-tier-breakdown.png)

## Why it is interesting

| | |
|---|---|
| **Cascade that abstains** | exact reference → amount + date window → fuzzy text → split (1-N / N-1) → embeddings (pgvector) → LLM referee. A tier takes a match only if it is *unambiguous*; otherwise the lines fall through to the next tier or to a person ([ADR 0001](docs/adr/0001-cascade-of-tiers-that-abstain.md)). |
| **Balanced to the cent, in the database** | a match group is 1-1 / 1-N / N-1, one account, one currency, `sum(bank) = sum(ledger)`, judged by a **deferred constraint trigger** at COMMIT. No client, script or `psql` session can commit an unbalanced match ([ADR 0002](docs/adr/0002-balanced-groups-enforced-in-the-database.md)). |
| **The LLM is a referee, not a decider** | its answers are validated, capped at 0.80 confidence and a CHECK constraint makes it impossible to store them as auto-matched. Works without any key (offline embedder + heuristic referee) ([ADR 0003](docs/adr/0003-the-llm-is-a-referee-not-a-decider.md)). |
| **Measured, with ground truth** | a seeded synthetic month with known answers: auto-match precision, recall per case kind, and the cases that stay unmatched on purpose. |
| **Postgres doing real work** | partial indexes on "still unmatched" (13x smaller), generated normalisation columns identical in SQL and Python, `pg_trgm` GIN, `pgvector` HNSW, advisory locks, `SELECT … FOR UPDATE`, `unnest` bulk inserts ([docs/database.md](docs/database.md)). |

## Screenshots

| Review queue (embedding and LLM-referee proposals) | A split match: 1 bank line = 4 invoices |
|---|---|
| ![](docs/screenshots/03-review-queue.png) | ![](docs/screenshots/04-split-match-1-to-n.png) |
| **Unmatched: nearest ledger entries by embedding + balanced manual match** | **Benchmark against ground truth** |
| ![](docs/screenshots/06-unmatched-suggestions-manual.png) | ![](docs/screenshots/08-benchmark.png) |

More: [after loading the sample month](docs/screenshots/01-sample-loaded.png) · [exact match](docs/screenshots/04b-exact-match.png) · [after rejecting a proposal](docs/screenshots/05-after-reject.png) · [Swagger UI](docs/screenshots/07-swagger-ui.png) · [EXPLAIN ANALYZE](docs/screenshots/09-explain-analyze.png)

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    W[Next.js review console]
  end
  subgraph Gateway["gateway (NestJS)"]
    I[Import: CSV dialects + camt.053 parser + dedupe]
    R[Review: approve / reject / manual match]
  end
  subgraph Matcher["matcher (FastAPI)"]
    E[Engine: 6 tiers] --> S[Scoring + split search<br/>pure domain code]
    E --> RF[Referee port]
    E --> EM[Embedder port]
  end
  DB[(PostgreSQL 16<br/>pg_trgm · pgvector<br/>balance triggers)]
  W -->|REST| Gateway
  Gateway -->|POST /runs| Matcher
  Gateway --> DB
  Matcher --> DB
  RF -.-> LLM[(OpenAI-compatible LLM<br/>optional)]
  EM -.-> LLM
```

Two services, one schema, one owner of the rules: the **database**. The gateway owns imports and human decisions; the
matcher owns proposing matches. Both are layered `domain → application → infrastructure → interface`; the domain
code (parsers, scoring, split search) has no framework imports.

### The tiers

| # | Tier | Evidence | Auto-match? |
|---|---|---|---|
| 1 | `exact` | same normalised reference **and** same amount (dates may be weeks apart) | yes (1.0) |
| 2 | `amount_date` | same amount within ±3 days, and the pair is the *only* candidate on both sides | yes if text corroborates (≥ 0.85), else review |
| 3 | `fuzzy` | same amount within ±10 days, several candidates: trigram + token overlap of counterparty/narrative decide, with a required margin over the runner-up | yes if ≥ 0.85 |
| 4 | `split` | 1 bank line = sum of 2-4 ledger entries (or the reverse) found by exact subset-sum over text-relevant candidates; a second equally plausible combination lowers confidence | rarely: usually review |
| 5 | `embedding` | same amount within ±45 days, nearest neighbour by cosine distance (late payments with abbreviated narratives) | review |
| 6 | `llm` | referee picks among ≤ 4 same-amount candidates or abstains | **never** (DB constraint) |

## Results on the synthetic month

`python -m reconcile eval` (seeded; 136 bank lines, 143 ledger entries, 112 ground-truth groups, 34 lines that must stay unmatched):

| metric | result |
|---|---|
| auto-match precision | **100 %** (85 / 85) |
| recall, any status (auto + queued for review) | 94.6 % |
| recall, auto-matched only | 75.9 % |
| share of proposals sent to a human | 25.4 % |
| noise lines (fees, uncleared cheques, equal-amount traps) auto-matched | **0 of 34**. 16 are *proposed* to review, where a human rejects them |
| recall on "ambiguous" (equal amount, equal date, narratives that name nobody) | **0 %**: stays open on purpose |

Be careful reading this: the data is **synthetic** and written by the same author as the engine. It proves the engine
does what it claims on these patterns (and guards against regressions: `tests/test_benchmark.py`), not that it will
score 100 % on your bank. The numbers are reproducible and not tuned after the fact. The ambiguous cases are the
honest limit.

## Features

- **Import**: CSV with auto-detected delimiter and decimal convention (`1.234,56` vs `1,234.56`), Turkish and English
  headers, signed amount or debit/credit columns, `dd.MM.yyyy` / ISO dates; **ISO 20022 camt.053** with batch entries
  split into their transaction details and an `opening + entries = closing` balance check; DTDs refused (XXE).
- **Idempotent**: the same file twice is a no-op; overlapping statements never double-book (bank id, or content hash +
  occurrence counter so two real identical coffees stay two lines).
- **Exact money**: decimal strings and `BigInt` minor units in TypeScript, `Decimal`/integers in Python, `NUMERIC(20,4)` in PostgreSQL; never a float.
- **Review console**: queue with side-by-side evidence and the engine's rationale, approve / reject (a rejected pair is
  remembered and never proposed again), manual 1-1 / 1-N / N-1 matching that only enables when amounts balance,
  "similar entries" by pgvector.
- **Safe concurrency**: one run per account (advisory lock), group claims are compare-and-set, decisions are serialised per group.
- **Provider-agnostic AI**: offline by default, any OpenAI-compatible endpoint (Gemini, Groq, Ollama) via env.

## Tech stack

PostgreSQL 16 (`pg_trgm`, `pgvector`) · NestJS 11 + `pg` (raw SQL) + zod · FastAPI + psycopg 3 + pydantic-settings ·
Next.js 15 · Testcontainers · Docker Compose · GitHub Actions · ruff + `mypy --strict` · ESLint + Prettier + TypeScript strict.

## Quick start

```bash
git clone https://github.com/nacikaratas/reconcile-ai && cd reconcile-ai
docker compose up -d --build --wait
open http://localhost:3004        # click "Load sample month", then "Run reconciliation"
```

| Service | URL |
|---|---|
| Review console | http://localhost:3004 |
| Gateway + Swagger UI | http://localhost:3003 · http://localhost:3003/docs |
| Matcher | http://localhost:8003/docs |
| PostgreSQL | `localhost:5434` (`postgres` / `postgres`, db `reconcile`) |

No API key is needed. To use a real model for embeddings and the referee, copy `.env.example` to `.env`, set
`LLM_MODE=openai` and an `LLM_API_KEY` (Gemini has a free tier; Ollama runs locally), then `docker compose up -d`.

## API examples

```bash
# 1. an account, then a bank statement (CSV or camt.053 is auto-detected) and a ledger export
curl -X POST localhost:3003/accounts -H 'content-type: application/json' -d '{"name":"Main TRY","currency":"TRY"}'
curl -X POST 'localhost:3003/accounts/1/statements?filename=bank.csv' -H 'content-type: text/csv' --data-binary @samples/bank-part1.csv
curl -X POST 'localhost:3003/accounts/1/statements?filename=nov.xml'  -H 'content-type: application/xml' --data-binary @samples/bank-part2.camt053.xml
curl -X POST localhost:3003/accounts/1/ledger -H 'content-type: text/csv' --data-binary @samples/ledger.csv

# 2. match (runs all six tiers on what is still open)
curl -X POST localhost:3003/accounts/1/reconcile
#  {"run_id":1,"embedded":279,"tiers":[{"tier":"exact","proposed":36,"auto_matched":36,...},...],"unmatched_bank":16,"unmatched_ledger":14}

# 3. review
curl 'localhost:3003/accounts/1/groups?status=pending_review&limit=5'
curl -X POST localhost:3003/groups/42/approve -H 'content-type: application/json' -d '{"by":"ayse"}'
curl -X POST localhost:3003/groups/43/reject  -H 'content-type: application/json' -d '{"by":"ayse"}'   # released + never proposed again
curl -X POST localhost:3003/accounts/1/manual-match -H 'content-type: application/json' \
     -d '{"bankIds":[8],"ledgerIds":[31,32]}'                  # 422 "unbalanced" unless the amounts add up
```

## Tests

**127 tests**: 64 matcher (26 unit + 38 integration) and 63 gateway (41 unit + 22 integration). Integration tests run
against a real PostgreSQL 16 + pgvector in Testcontainers (Docker required).

```bash
cd matcher && python -m venv .venv && .venv/Scripts/pip install -r requirements-dev.txt    # Scripts → bin on Linux/macOS
pytest -q -m "not integration"      # unit, no Docker
pytest -q                           # everything
ruff check . && mypy reconcile tests
python -m reconcile eval            # the ground-truth benchmark
python -m reconcile explain         # EXPLAIN ANALYZE benchmark (needs DATABASE_URL to a pgvector server)

cd gateway && npm ci && npm run test:cov && npm run test:integration && npm run lint
```

What the tests pin down: domain coverage 99 % (matcher) and 96.5 % (gateway); the **deferred balance trigger** (unbalanced,
N-N, empty, mixed currency, mixed account, illegal status transitions); **SQL ⇄ Python parity** of `norm_text` and
`pg_trgm.similarity`; each tier on real tables; rejected pairs never come back; **races**: concurrent runs on one account
(second is refused), 4 simultaneous rejects of one group (exactly one wins), 4 analysts matching the same line (exactly
one wins); a rogue referee returning an unoffered id; XXE/DTD refusal; timezone-independent dates.

## Project structure

```text
db/migrations/0001_schema.sql        schema, generated columns, indexes, triggers
matcher/reconcile/
  domain/        text.py (normalisation, trigrams) · scoring.py (selection, split search) · embedding.py · models.py (Policy)
  application/   engine.py (the six tiers) · ports.py
  infrastructure/ pg_store.py (candidate SQL) · embedders.py · referees.py · migrate.py
  interface/     api.py (FastAPI)
  simulation/    scenario.py (ground truth) · evaluate.py · bench.py (EXPLAIN) · samples.py
gateway/src/
  domain/        money · dates · csv · tabular · camt053 · dedupe
  application/   import-service · review-service · demo-service · ports
  infrastructure/ pg-* repositories · matcher-client · pool (migrations)
  interface/     controller · zod schemas · exception filter
web/             Next.js review console + Playwright screenshot script
samples/         bank-part1.csv, bank-part2.camt053.xml, ledger.csv, ground-truth.json
docs/            adr/ · database.md · explain-queries.txt · benchmark.txt · screenshots/
```

## Engineering decisions

- [ADR 0001: a cascade of tiers that abstain](docs/adr/0001-cascade-of-tiers-that-abstain.md)
- [ADR 0002: balanced groups enforced by a deferred constraint trigger](docs/adr/0002-balanced-groups-enforced-in-the-database.md)
- [ADR 0003: the LLM is an advisory referee](docs/adr/0003-the-llm-is-a-referee-not-a-decider.md)
- [Database design, indexes and measured `EXPLAIN ANALYZE`](docs/database.md)

A bug worth mentioning: the Turkish-letter folding table was written with 13 source letters and 14 target letters.
Python's `str.maketrans` refused it at import time, but SQL `translate()` would have *silently mis-mapped* letters
(`Ğ` → `s`). The SQL and Python implementations are now pinned together by a parity test over Turkish sample strings.

## Roadmap (deliberately not in this release)

- Amount tolerance / fee splitting (bank fee netted from a transfer), FX differences and multi-currency accounts.
- N-N groups with a reviewer-assisted split; partial payments with a remaining open balance.
- Learn from approvals/rejections (re-weight tiers per counterparty); `match_rejections` is the training signal.
- Authentication and roles (approver vs importer), audit export. The API is unauthenticated: run it behind your own gateway.
- MT940 and OFX import; streaming imports for very large files; pagination cursors instead of offsets.

## Live demo (zero budget)

The stack needs a PostgreSQL with `pgvector`, so a free-tier deploy is: **Neon** (free, supports pgvector) for the
database, **Render** or **Koyeb** free web services for `gateway` and `matcher` (build with the Dockerfiles, context =
repo root, set `DATABASE_URL`, `MATCHER_URL`, `CORS_ORIGINS`), and **Vercel** for `web` (root directory `web`,
`NEXT_PUBLIC_API_URL` = the gateway URL). Free tiers sleep; the first request after idle is slow. Otherwise the
screenshots and `docker compose up` are enough.

## License

MIT, see [LICENSE](LICENSE).

---

## 🇹🇷 Türkçe Özet

**reconcile-ai**, banka ekstresi satırlarını muhasebe (defter) kayıtlarıyla eşleştiren bir **banka mutabakat motorudur**.
CSV ve ISO 20022 **camt.053** ekstrelerini içe aktarır; eşleştirmeyi kesinlikten olasılığa doğru katmanlarla yapar
(birebir referans → tutar + tarih penceresi → bulanık metin → bölünmüş 1-N / N-1 → embedding → LLM hakemi) ve **emin
olmadığı her şeyi insan onayına bırakır**.

- **Tahmin yürütmez:** bir katman, adayın tek ve net olduğu durumda eşleştirir; belirsizse bir sonraki katmana ya da
  insana bırakır.
- **Veritabanı koruma altına alır:** her eşleşme grubu kuruşu kuruşuna dengeli olmalıdır (1-1, 1-N, N-1); bunu
  *ertelenmiş (deferred) constraint trigger* garanti eder. Hiçbir istemci dengesiz eşleşmeyi commit edemez.
- **LLM sadece hakemdir:** cevabı doğrulanır, güveni 0,80 ile sınırlanır ve veritabanı kısıtı onu otomatik eşleşme
  olarak kaydetmeye izin vermez. Anahtar olmadan da çalışır (çevrimdışı embedding + sezgisel hakem).
- **Ölçülmüştür:** sentetik ama gerçek cevabı bilinen bir ayda otomatik eşleşme kesinliği %100 (85/85), toplam
  yakalama oranı %94,6; "belirsiz" vakalar bilerek eşleşmeden bırakılır. Veri sentetiktir, bu sonuçlar her bankada
  geçerli olacağı anlamına gelmez.
- **Çalıştırmak için:** `docker compose up -d --build --wait` ve http://localhost:3004 adresini açın.
- 127 test (Testcontainers ile gerçek PostgreSQL + pgvector), CI, 3 ADR, `EXPLAIN ANALYZE` ölçümleri.
