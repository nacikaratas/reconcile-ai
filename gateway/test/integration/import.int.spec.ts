import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import request from 'supertest';
import { resetDb, startStack, type Stack } from './harness';

const samples = (name: string) =>
  readFileSync(resolve(__dirname, '../../../samples', name), 'utf8');

describe('import (CSV + camt.053 + ledger) against PostgreSQL', () => {
  let stack: Stack;
  const http = () => request(stack.app.getHttpServer());
  let accountId: number;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stack.stop();
  });
  beforeEach(async () => {
    await resetDb(stack.pool);
    const res = await http().post('/accounts').send({ name: 'Main', currency: 'try' }).expect(201);
    accountId = res.body.id;
  });

  const postText = (path: string, body: string, type = 'text/csv') =>
    http().post(path).set('content-type', `${type}; charset=utf-8`).send(body);

  it('imports a Turkish CSV statement and exposes exact decimal strings', async () => {
    const res = await postText(
      `/accounts/${accountId}/statements?filename=bank.csv`,
      samples('bank-part1.csv'),
    ).expect(201);
    expect(res.body).toMatchObject({
      format: 'csv',
      fileName: 'bank.csv',
      duplicateFile: false,
      balanceOk: null,
      duplicateLines: 0,
    });
    expect(res.body.inserted).toBe(res.body.lineCount);
    const open = await http().get(`/accounts/${accountId}/unmatched?side=bank&limit=2`).expect(200);
    expect(open.body.total).toBe(res.body.inserted);
    expect(open.body.items[0]).toMatchObject({
      date: '2026-10-18',
      amount: '2939.7900',
      currency: 'TRY',
      externalId: 'BK-0001',
    });
  });

  it('importing the very same file twice changes nothing', async () => {
    const csv = samples('bank-part1.csv');
    await postText(`/accounts/${accountId}/statements`, csv).expect(201);
    const again = await postText(`/accounts/${accountId}/statements`, csv).expect(201);
    expect(again.body).toMatchObject({ duplicateFile: true, inserted: 0 });
    const { rows } = await stack.pool.query('SELECT count(*)::int AS n FROM bank_transactions');
    expect(rows[0].n).toBe(again.body.lineCount);
  });

  it('overlapping statements never double-book (bank ids, and content hash with occurrence counter)', async () => {
    const a =
      'Tarih;Açıklama;Tutar\n03.11.2026;Kahve;-10,00\n03.11.2026;Kahve;-10,00\n04.11.2026;Kira;-1.000,00\n';
    const b =
      'Tarih;Açıklama;Tutar\n03.11.2026;Kahve;-10,00\n03.11.2026;Kahve;-10,00\n04.11.2026;Kira;-1.000,00\n05.11.2026;Maaş;5.000,00\n';
    expect((await postText(`/accounts/${accountId}/statements`, a)).body).toMatchObject({
      inserted: 3,
    });
    const second = await postText(`/accounts/${accountId}/statements`, b);
    expect(second.body).toMatchObject({ lineCount: 4, inserted: 1, duplicateLines: 3 });
    const { rows } = await stack.pool.query(
      "SELECT count(*)::int AS n FROM bank_transactions WHERE description = 'Kahve'",
    );
    expect(rows[0].n).toBe(2); // two genuine identical coffees stay two lines
  });

  it('imports camt.053, verifies the balance, adopts the IBAN, and keeps statement metadata', async () => {
    const res = await postText(
      `/accounts/${accountId}/statements?filename=nov.xml`,
      samples('bank-part2.camt053.xml'),
      'application/xml',
    ).expect(201);
    expect(res.body).toMatchObject({ format: 'camt053', balanceOk: true });
    const acct = await http().get('/accounts').expect(200);
    expect(acct.body[0].iban).toBe('TR330006100519786457841326');
    const statements = await http().get(`/accounts/${accountId}/statements`).expect(200);
    expect(statements.body[0]).toMatchObject({ format: 'camt053', balanceOk: true });
    expect(Number(statements.body[0].closingBalance)).toBeGreaterThan(0);
  });

  it('flags a camt.053 whose balances do not add up, but still imports it', async () => {
    const broken = samples('bank-part2.camt053.xml').replace(
      /(<Cd>CLBD<\/Cd>.*?<Amt Ccy="TRY">)[\d.]+/,
      '$11.00',
    );
    const res = await postText(
      `/accounts/${accountId}/statements`,
      broken,
      'application/xml',
    ).expect(201);
    expect(res.body.balanceOk).toBe(false);
    expect(res.body.warnings.join(' ')).toMatch(/closing balance/);
  });

  it('refuses a statement for another IBAN, another currency, a DTD, and malformed rows', async () => {
    await http().post('/accounts').send({ name: 'EUR', currency: 'EUR' }).expect(201);
    await postText(
      `/accounts/${accountId}/statements`,
      samples('bank-part2.camt053.xml'),
      'application/xml',
    ).expect(201); // adopts the IBAN
    const other = (
      await http()
        .post('/accounts')
        .send({ name: 'Other', currency: 'TRY', iban: 'DE89370400440532013000' })
        .expect(201)
    ).body.id;
    const mismatch = await postText(
      `/accounts/${other}/statements`,
      samples('bank-part2.camt053.xml').replace('STMT-2026-11-B', 'x'),
      'application/xml',
    ).expect(422);
    expect(mismatch.body.message).toMatch(/IBAN/);
    const eur = (await http().get('/accounts')).body.find(
      (a: { currency: string }) => a.currency === 'EUR',
    ).id;
    expect(
      (await postText(`/accounts/${eur}/statements`, samples('bank-part1.csv')).expect(201)).body
        .inserted,
    ).toBeGreaterThan(0); // CSV carries no currency: assumed to be the account's
    await postText(
      `/accounts/${eur}/statements`,
      samples('bank-part2.camt053.xml'),
      'application/xml',
    ).expect(422); // camt says TRY
    await postText(
      `/accounts/${accountId}/statements`,
      '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><Document/>',
      'application/xml',
    ).expect(422);
    const bad = await postText(
      `/accounts/${accountId}/statements`,
      'Tarih;Tutar\n99.99.2026;5\n',
    ).expect(422);
    expect(bad.body.message).toMatch(/row 1/);
    await postText(`/accounts/${accountId}/statements`, '   ').expect(422);
  });

  it('imports ledger entries from CSV and JSON, deduplicating on document number', async () => {
    const csv = await postText(`/accounts/${accountId}/ledger`, samples('ledger.csv')).expect(201);
    expect(csv.body).toMatchObject({ duplicateLines: 0 });
    expect(csv.body.inserted).toBe(csv.body.lineCount);
    const again = await postText(`/accounts/${accountId}/ledger`, samples('ledger.csv')).expect(
      201,
    );
    expect(again.body).toMatchObject({ inserted: 0, duplicateLines: csv.body.lineCount });

    const json = await http()
      .post(`/accounts/${accountId}/ledger`)
      .send({
        entries: [
          {
            externalId: 'X-1',
            date: '2026-11-01',
            amount: '12.50',
            description: 'Manual',
            counterparty: 'ACME',
            reference: 'R1',
          },
        ],
      })
      .expect(201);
    expect(json.body.inserted).toBe(1);
    await http()
      .post(`/accounts/${accountId}/ledger`)
      .send({ entries: [{ date: '01.11.2026', amount: '1' }] })
      .expect(422);
    await http()
      .post(`/accounts/${accountId}/ledger`)
      .send({ entries: [{ date: '2026-11-01', amount: '0' }] })
      .expect(422);
    await http()
      .post(`/accounts/${accountId}/ledger`)
      .send({ entries: [{ date: '2026-11-01', amount: '1', currency: 'USD' }] })
      .expect(422);
  });

  it('validates account input and unknown ids', async () => {
    await http().post('/accounts').send({ name: '', currency: 'TRY' }).expect(422);
    await http().post('/accounts').send({ name: 'x', currency: 'TURKISH' }).expect(422);
    await http().post('/accounts').send({ name: 'x', currency: 'TRY', iban: 'nope' }).expect(422);
    await http().get('/accounts/9999/summary').expect(404);
    await http().get('/accounts/abc/summary').expect(400);
    const dup = { name: 'A', currency: 'TRY', iban: 'DE89370400440532013000' };
    await http().post('/accounts').send(dup).expect(201);
    await http().post('/accounts').send(dup).expect(409);
  });

  it('the demo seed loads the whole sample month through the real import path, twice safely', async () => {
    const first = await http().post('/demo/seed?reconcile=false').expect(200);
    expect(first.body.imports.csv.inserted).toBe(68);
    expect(first.body.imports.camt).toMatchObject({ inserted: 68, balanceOk: true });
    expect(first.body.imports.ledger.inserted).toBe(143);
    const second = await http().post('/demo/seed?reconcile=false').expect(200);
    expect(second.body.imports.csv.duplicateFile).toBe(true);
    expect(second.body.imports.camt.duplicateFile).toBe(true);
    expect(second.body.imports.ledger.inserted).toBe(0);
    await http().post('/demo/seed').expect(200);
    expect(stack.matcher.run).toHaveBeenCalledWith(first.body.account.id);
  });

  it('exposes OpenAPI documentation', async () => {
    const doc = await http().get('/docs-json').expect(200);
    expect(Object.keys(doc.body.paths)).toEqual(
      expect.arrayContaining([
        '/accounts/{id}/statements',
        '/groups/{id}/reject',
        '/accounts/{id}/reconcile',
      ]),
    );
  });
});
