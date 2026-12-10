import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { ConflictError, NotFoundError, ValidationError } from '../domain/errors';
import type { GroupStatus, GroupView, LineView, Suggestion, Summary } from '../application/models';
import { TOKENS, type GroupFilter, type ReviewPort } from '../application/ports';
import { PgAccounts } from './pg-accounts';

const CHECK_VIOLATION = '23514';

const LINE_JSON = (alias: string, day: string) =>
  `COALESCE((SELECT json_agg(json_build_object('id', x.id, 'date', x.${day}, 'amount', x.amount::text, 'currency', x.currency,
      'description', x.description, 'counterparty', x.counterparty, 'reference', x.reference, 'externalId', x.external_id) ORDER BY x.id)
    FROM ${alias} x WHERE x.match_group_id = g.id), '[]'::json)`;

const GROUP_SELECT = `
  SELECT g.id, g.tier, g.status, g.confidence::float8 AS confidence, g.rationale, g.decided_by, g.decided_at, g.created_at,
         ${LINE_JSON('bank_transactions', 'booking_date')} AS bank,
         ${LINE_JSON('ledger_entries', 'entry_date')} AS ledger
  FROM match_groups g`;

interface GroupRow {
  id: number;
  tier: GroupView['tier'];
  status: GroupStatus;
  confidence: number;
  rationale: string;
  decided_by: string | null;
  decided_at: Date | null;
  created_at: Date;
  bank: LineView[];
  ledger: LineView[];
}
const toGroup = (r: GroupRow): GroupView => ({
  id: r.id,
  tier: r.tier,
  status: r.status,
  confidence: r.confidence,
  rationale: r.rationale,
  decidedBy: r.decided_by,
  decidedAt: r.decided_at?.toISOString() ?? null,
  createdAt: r.created_at.toISOString(),
  bank: r.bank,
  ledger: r.ledger,
});

@Injectable()
export class PgReview implements ReviewPort {
  constructor(
    @Inject(TOKENS.pool) private readonly pool: Pool,
    private readonly accounts: PgAccounts,
  ) {}

  async summary(accountId: number): Promise<Summary> {
    const account = await this.accounts.get(accountId);
    const { rows } = await this.pool.query(
      `SELECT
         (SELECT count(*) FROM bank_transactions WHERE account_id = $1)::int AS bank_total,
         (SELECT count(*) FROM bank_transactions WHERE account_id = $1 AND match_group_id IS NOT NULL)::int AS bank_matched,
         (SELECT COALESCE(sum(amount), 0) FROM bank_transactions WHERE account_id = $1 AND match_group_id IS NULL)::text AS bank_open_amount,
         (SELECT count(*) FROM ledger_entries WHERE account_id = $1)::int AS ledger_total,
         (SELECT count(*) FROM ledger_entries WHERE account_id = $1 AND match_group_id IS NOT NULL)::int AS ledger_matched,
         (SELECT COALESCE(sum(amount), 0) FROM ledger_entries WHERE account_id = $1 AND match_group_id IS NULL)::text AS ledger_open_amount`,
      [account.id],
    );
    const s = rows[0];
    const groups = await this.pool.query<{ status: GroupStatus; n: number }>(
      'SELECT status, count(*)::int AS n FROM match_groups WHERE account_id = $1 GROUP BY status',
      [accountId],
    );
    const tiers = await this.pool.query<{ tier: string; n: number }>(
      "SELECT tier, count(*)::int AS n FROM match_groups WHERE account_id = $1 AND status <> 'rejected' GROUP BY tier",
      [accountId],
    );
    const run = await this.pool.query(
      'SELECT id, started_at, finished_at, stats FROM match_runs WHERE account_id = $1 ORDER BY id DESC LIMIT 1',
      [accountId],
    );
    const byStatus: Record<GroupStatus, number> = {
      auto_matched: 0,
      pending_review: 0,
      approved: 0,
      rejected: 0,
    };
    groups.rows.forEach((r) => (byStatus[r.status] = r.n));
    const last = run.rows[0];
    return {
      account,
      bank: {
        total: s.bank_total,
        matched: s.bank_matched,
        unmatched: s.bank_total - s.bank_matched,
        unmatchedAmount: s.bank_open_amount,
      },
      ledger: {
        total: s.ledger_total,
        matched: s.ledger_matched,
        unmatched: s.ledger_total - s.ledger_matched,
        unmatchedAmount: s.ledger_open_amount,
      },
      groups: byStatus,
      byTier: Object.fromEntries(tiers.rows.map((r) => [r.tier, r.n])),
      lastRun: last
        ? {
            id: last.id,
            startedAt: last.started_at.toISOString(),
            finishedAt: last.finished_at?.toISOString() ?? null,
            stats: last.stats,
          }
        : null,
    };
  }

  async listGroups(accountId: number, filter: GroupFilter) {
    const where =
      'g.account_id = $1 AND ($2::text IS NULL OR g.status = $2) AND ($3::text IS NULL OR g.tier = $3)';
    const params = [accountId, filter.status ?? null, filter.tier ?? null];
    const total = await this.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM match_groups g WHERE ${where}`,
      params,
    );
    const { rows } = await this.pool.query<GroupRow>(
      `${GROUP_SELECT} WHERE ${where} ORDER BY g.confidence ASC, g.id LIMIT $4 OFFSET $5`,
      [...params, filter.limit, filter.offset],
    );
    return { total: (total.rows[0] as { n: number }).n, items: rows.map(toGroup) };
  }

  async getGroup(groupId: number): Promise<GroupView | undefined> {
    const { rows } = await this.pool.query<GroupRow>(`${GROUP_SELECT} WHERE g.id = $1`, [groupId]);
    return rows[0] ? toGroup(rows[0]) : undefined;
  }

  async unmatched(accountId: number, side: 'bank' | 'ledger', limit: number, offset: number) {
    const [table, day] =
      side === 'bank' ? ['bank_transactions', 'booking_date'] : ['ledger_entries', 'entry_date'];
    const total = await this.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE account_id = $1 AND match_group_id IS NULL`,
      [accountId],
    );
    const { rows } = await this.pool.query(
      `SELECT id, ${day}::text AS date, amount::text AS amount, currency, description, counterparty, reference, external_id AS "externalId"
       FROM ${table} WHERE account_id = $1 AND match_group_id IS NULL ORDER BY ${day}, id LIMIT $2 OFFSET $3`,
      [accountId, limit, offset],
    );
    return { total: (total.rows[0] as { n: number }).n, items: rows as LineView[] };
  }

  /** Nearest unmatched lines on the other side by embedding distance: this is the query the HNSW index serves. */
  async suggestions(side: 'bank' | 'ledger', lineId: number): Promise<Suggestion[]> {
    const [from, to, toDay] =
      side === 'bank'
        ? ['bank_transactions', 'ledger_entries', 'entry_date']
        : ['ledger_entries', 'bank_transactions', 'booking_date'];
    const src = await this.pool.query(`SELECT 1 FROM ${from} WHERE id = $1`, [lineId]);
    if (src.rowCount === 0) throw new NotFoundError(`${side} line ${lineId} not found`);
    const { rows } = await this.pool.query(
      `SELECT o.id, o.${toDay}::text AS date, o.amount::text AS amount, o.currency, o.description, o.counterparty, o.reference,
              o.external_id AS "externalId", (1 - (o.embedding <=> s.embedding))::float8 AS cosine, (o.amount = s.amount) AS "sameAmount"
       FROM ${from} s
       JOIN LATERAL (
         SELECT * FROM ${to} o WHERE o.account_id = s.account_id AND o.match_group_id IS NULL AND o.embedding IS NOT NULL
         ORDER BY o.embedding <=> s.embedding LIMIT 5) o ON true
       WHERE s.id = $1 AND s.embedding IS NOT NULL
       ORDER BY cosine DESC`,
      [lineId],
    );
    return rows as Suggestion[];
  }

  approve(groupId: number, by: string): Promise<GroupView> {
    return this.decide(groupId, by, async (client, status) => {
      if (status === 'approved') throw new ConflictError('this match is already approved');
      if (status === 'rejected') throw new ConflictError('this match was rejected');
      await client.query(
        "UPDATE match_groups SET status = 'approved', decided_by = $2, decided_at = now() WHERE id = $1",
        [groupId, by],
      );
    });
  }

  reject(groupId: number, by: string): Promise<GroupView> {
    return this.decide(groupId, by, async (client, status) => {
      if (status === 'rejected') throw new ConflictError('this match is already rejected');
      await client.query(
        "UPDATE match_groups SET status = 'rejected', decided_by = $2, decided_at = now() WHERE id = $1",
        [groupId, by],
      );
      // remember every bank x ledger pair of the group so it is never proposed again, then release the lines
      await client.query(
        `INSERT INTO match_rejections (bank_transaction_id, ledger_entry_id, group_id)
         SELECT b.id, l.id, $1 FROM bank_transactions b CROSS JOIN ledger_entries l
         WHERE b.match_group_id = $1 AND l.match_group_id = $1 ON CONFLICT DO NOTHING`,
        [groupId],
      );
      await client.query(
        'UPDATE bank_transactions SET match_group_id = NULL WHERE match_group_id = $1',
        [groupId],
      );
      await client.query(
        'UPDATE ledger_entries SET match_group_id = NULL WHERE match_group_id = $1',
        [groupId],
      );
    });
  }

  private async decide(
    groupId: number,
    by: string,
    apply: (c: PoolClient, status: GroupStatus) => Promise<void>,
  ): Promise<GroupView> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // FOR UPDATE: two analysts clicking at once are serialised, the second sees the first's decision
      const locked = await client.query<{ status: GroupStatus }>(
        'SELECT status FROM match_groups WHERE id = $1 FOR UPDATE',
        [groupId],
      );
      if (!locked.rows[0]) throw new NotFoundError(`match group ${groupId} not found`);
      await apply(client, locked.rows[0].status);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return (await this.getGroup(groupId)) as GroupView;
  }

  async manualMatch(
    accountId: number,
    bankIds: number[],
    ledgerIds: number[],
    by: string,
  ): Promise<GroupView> {
    const client = await this.pool.connect();
    let groupId: number;
    try {
      await client.query('BEGIN');
      const g = await client.query<{ id: number }>(
        `INSERT INTO match_groups (account_id, tier, confidence, status, rationale, decided_by, decided_at)
         VALUES ($1, 'manual', 1, 'approved', $2, $3, now()) RETURNING id`,
        [accountId, `matched by hand by ${by}`, by],
      );
      groupId = (g.rows[0] as { id: number }).id;
      for (const [table, ids] of [
        ['bank_transactions', bankIds],
        ['ledger_entries', ledgerIds],
      ] as const) {
        const res = await client.query(
          `UPDATE ${table} SET match_group_id = $1 WHERE id = ANY($2::bigint[]) AND account_id = $3 AND match_group_id IS NULL`,
          [groupId, ids, accountId],
        );
        if (res.rowCount !== ids.length)
          throw new ConflictError(
            'one of the selected lines does not exist on this account or is already matched',
          );
      }
      await client.query('COMMIT'); // the deferred balance trigger judges the group here
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((error as { code?: string }).code === CHECK_VIOLATION)
        throw new ValidationError((error as Error).message);
      throw error;
    } finally {
      client.release();
    }
    return (await this.getGroup(groupId)) as GroupView;
  }
}
