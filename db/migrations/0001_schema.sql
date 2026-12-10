-- reconcile-ai schema. Sign convention everywhere: positive = money IN (bank credit / GL debit on the bank account),
-- negative = money OUT. Money is NUMERIC(20,4), never float.

CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS vector;

-- ---------------------------------------------------------------------------------------------------------------------
-- Text normalisation lives in the database so that generated columns, trigram indexes and the Python matcher all see
-- the exact same string. IMMUTABLE is required for generated columns and index expressions.
-- ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION norm_text(input text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT btrim(regexp_replace(
    lower(translate(coalesce(input, ''), 'İIıŞşĞğÜüÖöÇç', 'iiissgguuoocc')),
    '[^a-z0-9]+', ' ', 'g'))
$$;

-- Reference key: alphanumerics only, upper-cased ("INV-2024/001" and "inv 2024 001" collide on purpose).
CREATE FUNCTION norm_key(input text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT upper(replace(norm_text(input), ' ', ''))
$$;

CREATE TABLE bank_accounts (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL CHECK (btrim(name) <> ''),
  iban       text UNIQUE,
  currency   char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE statements (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id      bigint NOT NULL REFERENCES bank_accounts (id),
  format          text NOT NULL CHECK (format IN ('csv', 'camt053')),
  file_name       text NOT NULL,
  file_sha256     char(64) NOT NULL,
  opening_balance numeric(20, 4),
  closing_balance numeric(20, 4),
  -- opening + sum(lines) = closing, when the file declares balances (camt.053 does, CSV usually does not)
  balance_ok      boolean,
  line_count      integer NOT NULL CHECK (line_count >= 0),
  inserted_count  integer NOT NULL CHECK (inserted_count >= 0 AND inserted_count <= line_count),
  imported_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, file_sha256)  -- importing the very same file twice is a no-op
);

CREATE TABLE match_runs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id  bigint NOT NULL REFERENCES bank_accounts (id),
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  stats       jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE match_groups (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id  bigint NOT NULL REFERENCES bank_accounts (id),
  run_id      bigint REFERENCES match_runs (id),
  tier        text NOT NULL CHECK (tier IN ('exact', 'amount_date', 'fuzzy', 'split', 'embedding', 'llm', 'manual')),
  confidence  numeric(4, 3) NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  status      text NOT NULL CHECK (status IN ('auto_matched', 'pending_review', 'approved', 'rejected')),
  rationale   text NOT NULL,
  decided_by  text,
  decided_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- a human decision is recorded exactly when the status says so
  CONSTRAINT decision_recorded CHECK ((status IN ('approved', 'rejected')) = (decided_at IS NOT NULL)),
  -- the LLM referee is advisory: its matches never skip the human queue
  CONSTRAINT llm_needs_human CHECK (tier <> 'llm' OR status <> 'auto_matched'),
  CONSTRAINT manual_is_decided CHECK (tier <> 'manual' OR status = 'approved')
);
CREATE INDEX match_groups_review_idx ON match_groups (account_id, confidence DESC) WHERE status = 'pending_review';
CREATE INDEX match_groups_run_idx ON match_groups (run_id);

CREATE TABLE bank_transactions (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id       bigint NOT NULL REFERENCES bank_accounts (id),
  statement_id     bigint NOT NULL REFERENCES statements (id),
  row_no           integer NOT NULL,
  booking_date     date NOT NULL,
  value_date       date,
  amount           numeric(20, 4) NOT NULL CHECK (amount <> 0),
  currency         char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  description      text NOT NULL DEFAULT '',
  counterparty     text NOT NULL DEFAULT '',
  reference        text NOT NULL DEFAULT '',
  external_id      text,
  dedupe_key       char(64) NOT NULL,
  description_norm text GENERATED ALWAYS AS (norm_text(description)) STORED,
  counterparty_norm text GENERATED ALWAYS AS (norm_text(counterparty)) STORED,
  reference_key    text GENERATED ALWAYS AS (norm_key(reference)) STORED,
  embedding        vector(256),
  match_group_id   bigint REFERENCES match_groups (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, dedupe_key)  -- overlapping statements never double-book a line
);

CREATE TABLE ledger_entries (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id       bigint NOT NULL REFERENCES bank_accounts (id),
  external_id      text,
  entry_date       date NOT NULL,
  amount           numeric(20, 4) NOT NULL CHECK (amount <> 0),
  currency         char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  description      text NOT NULL DEFAULT '',
  counterparty     text NOT NULL DEFAULT '',
  reference        text NOT NULL DEFAULT '',
  description_norm text GENERATED ALWAYS AS (norm_text(description)) STORED,
  counterparty_norm text GENERATED ALWAYS AS (norm_text(counterparty)) STORED,
  reference_key    text GENERATED ALWAYS AS (norm_key(reference)) STORED,
  embedding        vector(256),
  match_group_id   bigint REFERENCES match_groups (id),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ledger_external_uq ON ledger_entries (account_id, external_id) WHERE external_id IS NOT NULL;

-- A rejected pair is never proposed again: reviewers teach the matcher.
CREATE TABLE match_rejections (
  bank_transaction_id bigint NOT NULL REFERENCES bank_transactions (id),
  ledger_entry_id     bigint NOT NULL REFERENCES ledger_entries (id),
  group_id            bigint NOT NULL REFERENCES match_groups (id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bank_transaction_id, ledger_entry_id)
);

-- ---------------------------------------------------------------------------------------------------------------------
-- Indexes. All the hot ones are PARTIAL on "still unmatched": the working set of a reconciliation is tiny compared with
-- the history, so the indexes stay small and hot however many months are already reconciled.
-- ---------------------------------------------------------------------------------------------------------------------
-- tier 2/3: equality on amount, range on date -> one composite btree serves the date-window join
CREATE INDEX bank_open_amount_date_idx   ON bank_transactions (account_id, amount, booking_date) WHERE match_group_id IS NULL;
CREATE INDEX ledger_open_amount_date_idx ON ledger_entries    (account_id, amount, entry_date)   WHERE match_group_id IS NULL;
-- tier 1: reference equality
CREATE INDEX bank_open_ref_idx   ON bank_transactions (account_id, reference_key) WHERE match_group_id IS NULL AND reference_key <> '';
CREATE INDEX ledger_open_ref_idx ON ledger_entries    (account_id, reference_key) WHERE match_group_id IS NULL AND reference_key <> '';
-- tier 3 / split: fuzzy text, trigram GIN
CREATE INDEX ledger_open_desc_trgm_idx ON ledger_entries USING gin (description_norm gin_trgm_ops) WHERE match_group_id IS NULL;
CREATE INDEX ledger_open_cp_trgm_idx   ON ledger_entries USING gin (counterparty_norm gin_trgm_ops) WHERE match_group_id IS NULL;
-- tier 4: nearest neighbours by cosine distance
CREATE INDEX ledger_open_embedding_idx ON ledger_entries USING hnsw (embedding vector_cosine_ops) WHERE match_group_id IS NULL;
-- group membership lookups (review queue, balance trigger)
CREATE INDEX bank_group_idx   ON bank_transactions (match_group_id) WHERE match_group_id IS NOT NULL;
CREATE INDEX ledger_group_idx ON ledger_entries    (match_group_id) WHERE match_group_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------------------------------
-- Integrity: every live group balances to the cent, is 1-1, 1-N or N-1, and stays inside one account and one currency.
-- DEFERRED so a group can be assembled row by row inside a transaction and is judged once, at COMMIT.
-- ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION assert_group_balanced(gid bigint) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  g record;
  b record;
  l record;
BEGIN
  SELECT id, account_id, status INTO g FROM match_groups WHERE id = gid;
  IF NOT FOUND OR g.status = 'rejected' THEN
    RETURN;
  END IF;
  SELECT count(*) AS n, COALESCE(sum(amount), 0) AS total, count(DISTINCT currency) AS ccy,
         count(*) FILTER (WHERE account_id <> g.account_id) AS foreign_rows
    INTO b FROM bank_transactions WHERE match_group_id = gid;
  SELECT count(*) AS n, COALESCE(sum(amount), 0) AS total, count(DISTINCT currency) AS ccy,
         count(*) FILTER (WHERE account_id <> g.account_id) AS foreign_rows
    INTO l FROM ledger_entries WHERE match_group_id = gid;
  IF b.n = 0 OR l.n = 0 THEN
    RAISE EXCEPTION 'match group % must contain at least one bank line and one ledger entry', gid USING ERRCODE = '23514';
  END IF;
  IF b.n > 1 AND l.n > 1 THEN
    RAISE EXCEPTION 'match group % is N-N; only 1-1, 1-N and N-1 are allowed', gid USING ERRCODE = '23514';
  END IF;
  IF b.total <> l.total THEN
    RAISE EXCEPTION 'match group % is unbalanced: bank % vs ledger %', gid, b.total, l.total USING ERRCODE = '23514';
  END IF;
  IF b.foreign_rows > 0 OR l.foreign_rows > 0 THEN
    RAISE EXCEPTION 'match group % mixes accounts', gid USING ERRCODE = '23514';
  END IF;
  IF (SELECT count(DISTINCT c) FROM (
        SELECT currency AS c FROM bank_transactions WHERE match_group_id = gid
        UNION SELECT currency FROM ledger_entries WHERE match_group_id = gid) x) > 1 THEN
    RAISE EXCEPTION 'match group % mixes currencies', gid USING ERRCODE = '23514';
  END IF;
END $$;

CREATE FUNCTION check_member_group() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.match_group_id IS NOT NULL THEN
    PERFORM assert_group_balanced(OLD.match_group_id);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.match_group_id IS NOT NULL THEN
    PERFORM assert_group_balanced(NEW.match_group_id);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION check_group_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM assert_group_balanced(NEW.id);
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER bank_group_balanced AFTER INSERT OR UPDATE OF match_group_id, amount, currency ON bank_transactions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_member_group();
CREATE CONSTRAINT TRIGGER ledger_group_balanced AFTER INSERT OR UPDATE OF match_group_id, amount, currency ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_member_group();
CREATE CONSTRAINT TRIGGER group_not_empty AFTER INSERT OR UPDATE OF status ON match_groups
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_group_row();

-- Money columns of a posted line are immutable once matched (the dedupe_key already pins them for imports).
CREATE FUNCTION forbid_matched_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.match_group_id IS NOT NULL AND NEW.match_group_id IS NOT DISTINCT FROM OLD.match_group_id
     AND (NEW.amount <> OLD.amount OR NEW.currency <> OLD.currency) THEN
    RAISE EXCEPTION 'a matched line cannot change amount or currency; unmatch it first' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bank_forbid_matched_edit BEFORE UPDATE ON bank_transactions FOR EACH ROW EXECUTE FUNCTION forbid_matched_edit();
CREATE TRIGGER ledger_forbid_matched_edit BEFORE UPDATE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION forbid_matched_edit();

-- Group lifecycle: only forward transitions; the facts of a decision (tier, confidence, account, run) are frozen.
CREATE FUNCTION guard_group_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tier <> OLD.tier OR NEW.confidence <> OLD.confidence OR NEW.account_id <> OLD.account_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.rationale <> OLD.rationale THEN
    RAISE EXCEPTION 'match group % is immutable except for its status', OLD.id USING ERRCODE = '23514';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status IN ('auto_matched', 'pending_review') AND NEW.status IN ('approved', 'rejected'))
    OR (OLD.status = 'approved' AND NEW.status = 'rejected')) THEN
    RAISE EXCEPTION 'illegal match group transition % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER match_groups_guard BEFORE UPDATE ON match_groups FOR EACH ROW EXECUTE FUNCTION guard_group_update();
