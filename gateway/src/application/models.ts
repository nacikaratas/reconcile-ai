export interface Account {
  id: number;
  name: string;
  iban: string | null;
  currency: string;
  createdAt: string;
}

export interface ImportResult {
  statementId: number | null;
  format: 'csv' | 'camt053';
  fileName: string;
  lineCount: number;
  inserted: number;
  duplicateLines: number;
  duplicateFile: boolean;
  /** `null` when the file declares no balances (CSV); false means opening + lines != closing. */
  balanceOk: boolean | null;
  warnings: string[];
}

export interface LedgerImportResult {
  lineCount: number;
  inserted: number;
  duplicateLines: number;
  warnings: string[];
}

export interface LedgerInput {
  externalId?: string;
  date: string;
  amount: string;
  currency?: string;
  description: string;
  counterparty: string;
  reference: string;
}

export interface LineView {
  id: number;
  date: string;
  amount: string;
  currency: string;
  description: string;
  counterparty: string;
  reference: string;
  externalId: string | null;
}

export type GroupStatus = 'auto_matched' | 'pending_review' | 'approved' | 'rejected';
export type Tier = 'exact' | 'amount_date' | 'fuzzy' | 'split' | 'embedding' | 'llm' | 'manual';

export interface GroupView {
  id: number;
  tier: Tier;
  status: GroupStatus;
  confidence: number;
  rationale: string;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
  bank: LineView[];
  ledger: LineView[];
}

export interface Summary {
  account: Account;
  bank: { total: number; matched: number; unmatched: number; unmatchedAmount: string };
  ledger: { total: number; matched: number; unmatched: number; unmatchedAmount: string };
  groups: Record<GroupStatus, number>;
  byTier: Record<string, number>;
  lastRun: { id: number; startedAt: string; finishedAt: string | null; stats: unknown } | null;
}

export interface Suggestion extends LineView {
  cosine: number;
  sameAmount: boolean;
}

export interface MatcherRun {
  run_id: number;
  embedded: number;
  tiers: {
    tier: string;
    proposed: number;
    auto_matched: number;
    pending_review: number;
    skipped: number;
  }[];
  unmatched_bank: number;
  unmatched_ledger: number;
}
