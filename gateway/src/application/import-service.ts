import { Inject, Injectable } from '@nestjs/common';
import { checkBalance, parseCamt053 } from '../domain/camt053';
import { dedupeKeys, fileHash } from '../domain/dedupe';
import { ValidationError } from '../domain/errors';
import { parseTabular } from '../domain/tabular';
import type { ParsedStatement } from '../domain/types';
import type { ImportResult, LedgerImportResult, LedgerInput } from './models';
import { TOKENS, type AccountsPort, type ImportPort } from './ports';

@Injectable()
export class ImportService {
  constructor(
    @Inject(TOKENS.accounts) private readonly accounts: AccountsPort,
    @Inject(TOKENS.imports) private readonly imports: ImportPort,
  ) {}

  /** Import a bank statement file (CSV or ISO 20022 camt.053, detected from the content). */
  async importStatement(
    accountId: number,
    fileName: string,
    content: string,
  ): Promise<ImportResult> {
    const account = await this.accounts.get(accountId);
    const parsed = content.trimStart().startsWith('<')
      ? this.pickCamt(content, account.iban)
      : parseTabular(content, { defaultCurrency: account.currency });

    if (parsed.iban && account.iban && parsed.iban !== account.iban) {
      throw new ValidationError(
        `statement is for IBAN ${parsed.iban}, but this account is ${account.iban}`,
      );
    }
    const currencies = new Set(
      [parsed.currency, ...parsed.lines.map((l) => l.currency)].filter((c): c is string => !!c),
    );
    if ([...currencies].some((c) => c !== account.currency)) {
      throw new ValidationError(
        `statement currency ${[...currencies].join('/')} does not match account currency ${account.currency}`,
      );
    }

    const sha = fileHash(content);
    const existing = await this.imports.findStatementByHash(accountId, sha);
    if (existing) {
      return {
        statementId: existing.id,
        format: parsed.format,
        fileName,
        lineCount: existing.lineCount,
        inserted: 0,
        duplicateLines: existing.lineCount,
        duplicateFile: true,
        balanceOk: null,
        warnings: ['this exact file was already imported; nothing changed'],
      };
    }

    const balanceOk = checkBalance(parsed) ?? null;
    const warnings = [...parsed.warnings];
    if (balanceOk === false)
      warnings.push(
        'opening balance + transactions does not equal the closing balance: the file may be incomplete',
      );
    if (parsed.iban && !account.iban) await this.accounts.adoptIban(accountId, parsed.iban);

    const insert = await this.imports.insertStatement({
      accountId,
      format: parsed.format,
      fileName,
      fileSha256: sha,
      ...(parsed.openingBalance !== undefined && { openingBalance: parsed.openingBalance }),
      ...(parsed.closingBalance !== undefined && { closingBalance: parsed.closingBalance }),
      balanceOk,
      currency: account.currency,
      lines: parsed.lines,
      dedupeKeys: dedupeKeys(parsed.lines),
    });
    return {
      ...insert,
      format: parsed.format,
      fileName,
      duplicateFile: false,
      balanceOk,
      warnings,
    };
  }

  private pickCamt(xml: string, iban: string | null): ParsedStatement {
    const statements = parseCamt053(xml);
    if (statements.length === 1) return statements[0] as ParsedStatement;
    const match = iban ? statements.find((s) => s.iban === iban) : undefined;
    if (!match) {
      throw new ValidationError(
        `the file holds ${statements.length} statements; set the account IBAN so the right one can be picked`,
      );
    }
    return match;
  }

  /** Import ledger entries from a CSV export or from already-structured JSON. */
  async importLedger(
    accountId: number,
    input: { csv: string } | { entries: LedgerInput[] },
  ): Promise<LedgerImportResult> {
    const account = await this.accounts.get(accountId);
    let entries: LedgerInput[];
    let warnings: string[] = [];
    if ('csv' in input) {
      const parsed = parseTabular(input.csv, { defaultCurrency: account.currency });
      warnings = parsed.warnings;
      entries = parsed.lines.map((l) => ({
        ...(l.externalId && { externalId: l.externalId }),
        date: l.bookingDate,
        amount: l.amount,
        ...(l.currency && { currency: l.currency }),
        description: l.description,
        counterparty: l.counterparty,
        reference: l.reference,
      }));
    } else entries = input.entries;
    const wrong = entries.find((e) => e.currency && e.currency !== account.currency);
    if (wrong)
      throw new ValidationError(
        `ledger entry in ${wrong.currency} does not match account currency ${account.currency}`,
      );
    const { inserted, duplicates } = await this.imports.insertLedger(
      accountId,
      account.currency,
      entries,
    );
    return { lineCount: entries.length, inserted, duplicateLines: duplicates, warnings };
  }
}
