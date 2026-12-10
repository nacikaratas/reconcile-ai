import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import type { LedgerInput } from '../application/models';
import { TOKENS, type ImportPort, type StatementInsert } from '../application/ports';

@Injectable()
export class PgImports implements ImportPort {
  constructor(@Inject(TOKENS.pool) private readonly pool: Pool) {}

  async findStatementByHash(accountId: number, sha256: string) {
    const { rows } = await this.pool.query<{ id: number; line_count: number }>(
      'SELECT id, line_count FROM statements WHERE account_id = $1 AND file_sha256 = $2',
      [accountId, sha256],
    );
    return rows[0] ? { id: rows[0].id, lineCount: rows[0].line_count } : undefined;
  }

  /** Statement header and all its lines in one transaction; lines already known (overlapping exports) are skipped. */
  async insertStatement(input: StatementInsert) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const header = await client.query<{ id: number }>(
        `INSERT INTO statements (account_id, format, file_name, file_sha256, opening_balance, closing_balance, balance_ok, line_count, inserted_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0) RETURNING id`,
        [
          input.accountId,
          input.format,
          input.fileName,
          input.fileSha256,
          input.openingBalance ?? null,
          input.closingBalance ?? null,
          input.balanceOk,
          input.lines.length,
        ],
      );
      const statementId = (header.rows[0] as { id: number }).id;
      const n = input.lines.length;
      // one round trip for the whole file: unnest the columns, skip known dedupe keys
      const res = await client.query(
        `INSERT INTO bank_transactions (account_id, statement_id, row_no, booking_date, value_date, amount, currency, description, counterparty, reference, external_id, dedupe_key)
         SELECT $1, $2, t.row_no, t.booking_date, t.value_date, t.amount, $3, t.description, t.counterparty, t.reference, t.external_id, t.dedupe_key
         FROM unnest($4::int[], $5::date[], $6::date[], $7::numeric[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[]) AS t(row_no, booking_date, value_date, amount, description, counterparty, reference, external_id, dedupe_key)
         ON CONFLICT (account_id, dedupe_key) DO NOTHING`,
        [
          input.accountId,
          statementId,
          input.currency,
          input.lines.map((l) => l.rowNo),
          input.lines.map((l) => l.bookingDate),
          input.lines.map((l) => l.valueDate ?? null),
          input.lines.map((l) => l.amount),
          input.lines.map((l) => l.description),
          input.lines.map((l) => l.counterparty),
          input.lines.map((l) => l.reference),
          input.lines.map((l) => l.externalId ?? null),
          input.dedupeKeys,
        ],
      );
      const inserted = res.rowCount ?? 0;
      await client.query('UPDATE statements SET inserted_count = $2 WHERE id = $1', [
        statementId,
        inserted,
      ]);
      await client.query('COMMIT');
      return { statementId, lineCount: n, inserted, duplicateLines: n - inserted };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async insertLedger(accountId: number, currency: string, entries: LedgerInput[]) {
    if (entries.length === 0) return { inserted: 0, duplicates: 0 };
    const res = await this.pool.query(
      `INSERT INTO ledger_entries (account_id, external_id, entry_date, amount, currency, description, counterparty, reference)
       SELECT $1, t.external_id, t.entry_date, t.amount, $2, t.description, t.counterparty, t.reference
       FROM unnest($3::text[], $4::date[], $5::numeric[], $6::text[], $7::text[], $8::text[]) AS t(external_id, entry_date, amount, description, counterparty, reference)
       ON CONFLICT (account_id, external_id) WHERE external_id IS NOT NULL DO NOTHING`,
      [
        accountId,
        currency,
        entries.map((e) => e.externalId ?? null),
        entries.map((e) => e.date),
        entries.map((e) => e.amount),
        entries.map((e) => e.description),
        entries.map((e) => e.counterparty),
        entries.map((e) => e.reference),
      ],
    );
    const inserted = res.rowCount ?? 0;
    return { inserted, duplicates: entries.length - inserted };
  }

  async listStatements(accountId: number): Promise<unknown[]> {
    const { rows } = await this.pool.query(
      `SELECT id, format, file_name AS "fileName", opening_balance::text AS "openingBalance", closing_balance::text AS "closingBalance",
              balance_ok AS "balanceOk", line_count AS "lineCount", inserted_count AS "insertedCount", imported_at AS "importedAt"
       FROM statements WHERE account_id = $1 ORDER BY id`,
      [accountId],
    );
    return rows;
  }
}
