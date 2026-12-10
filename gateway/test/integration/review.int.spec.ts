import request from 'supertest';
import { ConflictError, UnavailableError } from '../../src/domain/errors';
import { EMPTY_RUN, resetDb, startStack, type Stack } from './harness';

describe('review queue, manual matching and database integrity', () => {
  let stack: Stack;
  const http = () => request(stack.app.getHttpServer());
  let acc: number;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stack.stop();
  });
  beforeEach(async () => {
    await resetDb(stack.pool);
    stack.matcher.run.mockReset().mockResolvedValue(EMPTY_RUN);
    acc = (await http().post('/accounts').send({ name: 'Main', currency: 'TRY' }).expect(201)).body
      .id;
    await stack.pool.query(
      "INSERT INTO statements (account_id, format, file_name, file_sha256, line_count, inserted_count) VALUES ($1,'csv','f',repeat('a',64),0,0)",
      [acc],
    );
  });

  let n = 0;
  async function bank(
    amount: string,
    extra: Record<string, string> = {},
    account = acc,
  ): Promise<number> {
    n++;
    const { rows } = await stack.pool.query(
      `INSERT INTO bank_transactions (account_id, statement_id, row_no, booking_date, amount, currency, description, counterparty, dedupe_key, embedding)
       VALUES ($1, (SELECT min(id) FROM statements), $2, '2026-11-05', $3, 'TRY', $4, $5, $6, $7::vector) RETURNING id`,
      [
        account,
        n,
        amount,
        extra.description ?? 'bank',
        extra.counterparty ?? '',
        `k${n}`,
        vec(extra.description ?? 'bank'),
      ],
    );
    return rows[0].id;
  }
  async function ledger(
    amount: string,
    extra: Record<string, string> = {},
    account = acc,
  ): Promise<number> {
    const { rows } = await stack.pool.query(
      `INSERT INTO ledger_entries (account_id, entry_date, amount, currency, description, counterparty, embedding)
       VALUES ($1, '2026-11-04', $2, 'TRY', $3, $4, $5::vector) RETURNING id`,
      [
        account,
        amount,
        extra.description ?? 'ledger',
        extra.counterparty ?? '',
        vec(extra.description ?? 'ledger'),
      ],
    );
    return rows[0].id;
  }
  /** Deterministic toy embedding: one hot dimension per first letter: enough to test ordering by cosine distance. */
  const vec = (text: string) =>
    `[${Array.from({ length: 256 }, (_, i) => (i === text.charCodeAt(0) % 256 ? 1 : 0.001)).join(',')}]`;

  /** What the matcher would write: a group over existing lines, in one transaction so the balance trigger is satisfied. */
  async function proposeGroup(
    bankIds: number[],
    ledgerIds: number[],
    status = 'pending_review',
    tier = 'fuzzy',
  ): Promise<number> {
    const c = await stack.pool.connect();
    try {
      await c.query('BEGIN');
      const g = await c.query(
        "INSERT INTO match_groups (account_id, tier, confidence, status, rationale) VALUES ($1,$2,0.7,$3,'test') RETURNING id",
        [acc, tier, status],
      );
      const id = g.rows[0].id;
      await c.query('UPDATE bank_transactions SET match_group_id=$1 WHERE id = ANY($2)', [
        id,
        bankIds,
      ]);
      await c.query('UPDATE ledger_entries SET match_group_id=$1 WHERE id = ANY($2)', [
        id,
        ledgerIds,
      ]);
      await c.query('COMMIT');
      return id;
    } finally {
      c.release();
    }
  }

  it('lists groups with exact amounts, lowest confidence first, filtered by status and tier', async () => {
    const g1 = await proposeGroup([await bank('100.50')], [await ledger('100.50')]);
    await proposeGroup([await bank('7.00')], [await ledger('7.00')], 'auto_matched', 'exact');
    const all = await http().get(`/accounts/${acc}/groups`).expect(200);
    expect(all.body.total).toBe(2);
    const pending = await http().get(`/accounts/${acc}/groups?status=pending_review`).expect(200);
    expect(pending.body.items).toHaveLength(1);
    expect(pending.body.items[0]).toMatchObject({
      id: g1,
      tier: 'fuzzy',
      confidence: 0.7,
      rationale: 'test',
    });
    expect(pending.body.items[0].bank[0]).toMatchObject({
      amount: '100.5000',
      date: '2026-11-05',
      currency: 'TRY',
    });
    expect((await http().get(`/accounts/${acc}/groups?tier=exact`)).body.total).toBe(1);
    await http().get(`/accounts/${acc}/groups?status=bogus`).expect(422);
  });

  it('approve is final: a second approve is a conflict, reject afterwards (unmatch) still works', async () => {
    const g = await proposeGroup([await bank('10.00')], [await ledger('10.00')]);
    const ok = await http().post(`/groups/${g}/approve`).send({ by: 'ayse' }).expect(200);
    expect(ok.body).toMatchObject({ status: 'approved', decidedBy: 'ayse' });
    await http().post(`/groups/${g}/approve`).send({}).expect(409);
    await http().post(`/groups/${g}/reject`).send({ by: 'ayse' }).expect(200); // approved -> rejected = unmatch
    await http().post(`/groups/${g}/approve`).send({}).expect(409);
    await http().post('/groups/999999/approve').send({}).expect(404);
  });

  it('reject releases the lines and remembers every pair so the engine never proposes it again', async () => {
    const b1 = await bank('600.00');
    const l1 = await ledger('250.00');
    const l2 = await ledger('350.00');
    const g = await proposeGroup([b1], [l1, l2]);
    const res = await http().post(`/groups/${g}/reject`).send({ by: 'mehmet' }).expect(200);
    expect(res.body.status).toBe('rejected');
    const { rows } = await stack.pool.query(
      'SELECT bank_transaction_id AS b, ledger_entry_id AS l FROM match_rejections ORDER BY l',
    );
    expect(rows).toEqual([
      { b: b1, l: l1 },
      { b: b1, l: l2 },
    ]);
    const open = await http().get(`/accounts/${acc}/unmatched?side=bank`).expect(200);
    expect(open.body.items.map((i: { id: number }) => i.id)).toEqual([b1]);
    expect((await http().get(`/accounts/${acc}/unmatched?side=ledger`)).body.total).toBe(2);
  });

  it('concurrent rejects are serialised: exactly one wins, the other gets a conflict', async () => {
    const g = await proposeGroup([await bank('42.00')], [await ledger('42.00')]);
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => http().post(`/groups/${g}/reject`).send({})),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    const { rows } = await stack.pool.query('SELECT count(*)::int AS n FROM match_rejections');
    expect(rows[0].n).toBe(1);
  });

  it('manual match: 1-1, 1-N and N-1 balance and are recorded as approved/manual', async () => {
    const one = await http()
      .post(`/accounts/${acc}/manual-match`)
      .send({ bankIds: [await bank('5.00')], ledgerIds: [await ledger('5.00')], by: 'ayse' })
      .expect(201);
    expect(one.body).toMatchObject({
      tier: 'manual',
      status: 'approved',
      confidence: 1,
      decidedBy: 'ayse',
    });
    const oneToMany = await http()
      .post(`/accounts/${acc}/manual-match`)
      .send({
        bankIds: [await bank('100.00')],
        ledgerIds: [await ledger('40.00'), await ledger('60.00')],
      })
      .expect(201);
    expect(oneToMany.body.ledger).toHaveLength(2);
    const manyToOne = await http()
      .post(`/accounts/${acc}/manual-match`)
      .send({
        bankIds: [await bank('1.10'), await bank('2.20')],
        ledgerIds: [await ledger('3.30')],
      })
      .expect(201);
    expect(manyToOne.body.bank).toHaveLength(2);
  });

  it('manual match refuses what the database refuses, with clear errors and nothing left behind', async () => {
    const b = await bank('10.00');
    const l = await ledger('9.99');
    const unbalanced = await http()
      .post(`/accounts/${acc}/manual-match`)
      .send({ bankIds: [b], ledgerIds: [l] })
      .expect(422);
    expect(unbalanced.body.message).toMatch(/unbalanced/);
    expect((await stack.pool.query('SELECT count(*)::int AS n FROM match_groups')).rows[0].n).toBe(
      0,
    );
    expect((await http().get(`/accounts/${acc}/unmatched?side=bank`)).body.total).toBe(1);

    await http()
      .post(`/accounts/${acc}/manual-match`)
      .send({ bankIds: [b, await bank('1')], ledgerIds: [l, await ledger('1')] })
      .expect(422); // N-N
    await http()
      .post(`/accounts/${acc}/manual-match`)
      .send({ bankIds: [b], ledgerIds: [] })
      .expect(422);
    await http()
      .post(`/accounts/${acc}/manual-match`)
      .send({ bankIds: [b, b], ledgerIds: [l] })
      .expect(422);

    const other = (await http().post('/accounts').send({ name: 'Other', currency: 'TRY' })).body.id;
    const foreign = await ledger('10.00', {}, other);
    await http()
      .post(`/accounts/${acc}/manual-match`)
      .send({ bankIds: [b], ledgerIds: [foreign] })
      .expect(409);
  });

  it('a line already in a group cannot be matched by hand a second time', async () => {
    const b = await bank('20.00');
    await proposeGroup([b], [await ledger('20.00')]);
    await http()
      .post(`/accounts/${acc}/manual-match`)
      .send({ bankIds: [b], ledgerIds: [await ledger('20.00')] })
      .expect(409);
  });

  it('two analysts matching the same line at once: exactly one wins', async () => {
    const b = await bank('77.00');
    const l1 = await ledger('77.00');
    const l2 = await ledger('77.00');
    const results = await Promise.all(
      [l1, l2, l1, l2].map((l) =>
        http()
          .post(`/accounts/${acc}/manual-match`)
          .send({ bankIds: [b], ledgerIds: [l] }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status !== 201).every((r) => r.status === 409)).toBe(true);
  });

  it('summary reports counts, open amounts, groups by status and tier', async () => {
    await proposeGroup([await bank('10.00')], [await ledger('10.00')]);
    await proposeGroup([await bank('11.00')], [await ledger('11.00')], 'auto_matched', 'exact');
    await bank('-3.25');
    await ledger('99.00');
    await stack.pool.query(
      'INSERT INTO match_runs (account_id, finished_at, stats) VALUES ($1, now(), \'{"x":1}\')',
      [acc],
    );
    const s = (await http().get(`/accounts/${acc}/summary`).expect(200)).body;
    expect(s.bank).toEqual({ total: 3, matched: 2, unmatched: 1, unmatchedAmount: '-3.2500' });
    expect(s.ledger).toMatchObject({
      total: 3,
      matched: 2,
      unmatched: 1,
      unmatchedAmount: '99.0000',
    });
    expect(s.groups).toEqual({ auto_matched: 1, pending_review: 1, approved: 0, rejected: 0 });
    expect(s.byTier).toEqual({ fuzzy: 1, exact: 1 });
    expect(s.lastRun.stats).toEqual({ x: 1 });
  });

  it('paginates unmatched lines and suggests nearest ledger entries by embedding', async () => {
    const b = await bank('50.00', { description: 'zeytin organik' });
    const close = await ledger('50.00', { description: 'zeytin organik avans' });
    await ledger('50.00', { description: 'boreas lojistik' });
    await ledger('50.00', { description: 'acme yazilim' });
    const page = await http()
      .get(`/accounts/${acc}/unmatched?side=ledger&limit=2&offset=1`)
      .expect(200);
    expect(page.body).toMatchObject({ total: 3 });
    expect(page.body.items).toHaveLength(2);
    const suggestions = (await http().get(`/bank-transactions/${b}/suggestions`).expect(200)).body;
    expect(suggestions[0]).toMatchObject({ id: close, sameAmount: true });
    expect(suggestions[0].cosine).toBeGreaterThan(suggestions[1].cosine);
    await http().get('/bank-transactions/99999/suggestions').expect(404);
    expect((await http().get(`/ledger-entries/${close}/suggestions`).expect(200)).body[0].id).toBe(
      b,
    );
  });

  it('reconcile delegates to the matcher and maps its failures', async () => {
    stack.matcher.run.mockResolvedValueOnce({ ...EMPTY_RUN, run_id: 7, unmatched_bank: 3 });
    expect((await http().post(`/accounts/${acc}/reconcile`).expect(200)).body).toMatchObject({
      run_id: 7,
      unmatched_bank: 3,
    });
    stack.matcher.run.mockRejectedValueOnce(
      new ConflictError('a reconciliation is already running for this account'),
    );
    await http().post(`/accounts/${acc}/reconcile`).expect(409);
    stack.matcher.run.mockRejectedValueOnce(new UnavailableError('matcher service unreachable'));
    expect((await http().post(`/accounts/${acc}/reconcile`).expect(502)).body.error).toBe(
      'unavailable',
    );
    await http().post('/accounts/4242/reconcile').expect(404);
  });

  it('the database blocks an unbalanced group even when written behind the API', async () => {
    const b = await bank('10.00');
    const l = await ledger('11.00');
    await expect(proposeGroup([b], [l])).rejects.toThrow(/unbalanced/);
  });
});
