export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3003';

export interface Account {
  id: number;
  name: string;
  iban: string | null;
  currency: string;
}
export interface Line {
  id: number;
  date: string;
  amount: string;
  currency: string;
  description: string;
  counterparty: string;
  reference: string;
  externalId: string | null;
}
export type Status = 'auto_matched' | 'pending_review' | 'approved' | 'rejected';
export interface Group {
  id: number;
  tier: string;
  status: Status;
  confidence: number;
  rationale: string;
  decidedBy: string | null;
  bank: Line[];
  ledger: Line[];
}
export interface Summary {
  account: Account;
  bank: { total: number; matched: number; unmatched: number; unmatchedAmount: string };
  ledger: { total: number; matched: number; unmatched: number; unmatchedAmount: string };
  groups: Record<Status, number>;
  byTier: Record<string, number>;
  lastRun: { id: number; finishedAt: string | null } | null;
}
export interface Suggestion extends Line {
  cosine: number;
  sameAmount: boolean;
}
export interface RunReport {
  run_id: number;
  embedded: number;
  tiers: { tier: string; proposed: number; auto_matched: number; pending_review: number; skipped: number }[];
  unmatched_bank: number;
  unmatched_ledger: number;
}

export async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, init);
  const body = (await res.json().catch(() => ({}))) as T & { message?: string };
  if (!res.ok) throw new Error(body.message ?? `${res.status} ${res.statusText}`);
  return body;
}

export const post = <T,>(path: string, body?: unknown) =>
  call<T>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

export const money = (amount: string): string => {
  const n = Number(amount);
  return n.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
