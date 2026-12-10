import type {
  Account,
  GroupStatus,
  GroupView,
  ImportResult,
  LedgerImportResult,
  LedgerInput,
  LineView,
  MatcherRun,
  Suggestion,
  Summary,
  Tier,
} from './models';
import type { ParsedLine } from '../domain/types';

export interface AccountsPort {
  create(input: { name: string; iban?: string; currency: string }): Promise<Account>;
  list(): Promise<Account[]>;
  get(id: number): Promise<Account>;
  findByName(name: string): Promise<Account | undefined>;
  adoptIban(id: number, iban: string): Promise<void>;
}

export interface StatementInsert {
  accountId: number;
  format: 'csv' | 'camt053';
  fileName: string;
  fileSha256: string;
  openingBalance?: string;
  closingBalance?: string;
  balanceOk: boolean | null;
  currency: string;
  lines: ParsedLine[];
  dedupeKeys: string[];
}

export interface ImportPort {
  findStatementByHash(
    accountId: number,
    sha256: string,
  ): Promise<{ id: number; lineCount: number } | undefined>;
  insertStatement(
    input: StatementInsert,
  ): Promise<Pick<ImportResult, 'statementId' | 'lineCount' | 'inserted' | 'duplicateLines'>>;
  insertLedger(
    accountId: number,
    currency: string,
    entries: LedgerInput[],
  ): Promise<{ inserted: number; duplicates: number }>;
  listStatements(accountId: number): Promise<unknown[]>;
}

export interface GroupFilter {
  status?: GroupStatus;
  tier?: Tier;
  limit: number;
  offset: number;
}

export interface ReviewPort {
  summary(accountId: number): Promise<Summary>;
  listGroups(
    accountId: number,
    filter: GroupFilter,
  ): Promise<{ total: number; items: GroupView[] }>;
  getGroup(groupId: number): Promise<GroupView | undefined>;
  unmatched(
    accountId: number,
    side: 'bank' | 'ledger',
    limit: number,
    offset: number,
  ): Promise<{ total: number; items: LineView[] }>;
  suggestions(side: 'bank' | 'ledger', lineId: number): Promise<Suggestion[]>;
  approve(groupId: number, by: string): Promise<GroupView>;
  reject(groupId: number, by: string): Promise<GroupView>;
  manualMatch(
    accountId: number,
    bankIds: number[],
    ledgerIds: number[],
    by: string,
  ): Promise<GroupView>;
}

export interface MatcherPort {
  run(accountId: number): Promise<MatcherRun>;
}

export const TOKENS = {
  accounts: Symbol('AccountsPort'),
  imports: Symbol('ImportPort'),
  review: Symbol('ReviewPort'),
  matcher: Symbol('MatcherPort'),
  config: Symbol('Config'),
  pool: Symbol('Pool'),
};

export type { LedgerImportResult };
