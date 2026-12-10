import { detectDelimiter, parseCsv } from '../../src/domain/csv';
import { parseTabular } from '../../src/domain/tabular';
import { dedupeKeys } from '../../src/domain/dedupe';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('parseCsv', () => {
  it('handles quotes, doubled quotes, embedded delimiters and newlines, CRLF and BOM', () => {
    const rows = parseCsv('﻿a,b,c\r\n"x, y","he said ""hi""","line1\nline2"\r\n\r\n1,2,3');
    expect(rows).toEqual([
      ['a', 'b', 'c'],
      ['x, y', 'he said "hi"', 'line1\nline2'],
      ['1', '2', '3'],
    ]);
  });
  it('detects the delimiter outside quotes', () => {
    expect(detectDelimiter('a;b;c\n1;2;3')).toBe(';');
    expect(detectDelimiter('"a;b",c,d')).toBe(',');
    expect(detectDelimiter('a\tb')).toBe('\t');
  });
  it('rejects an unterminated quote', () =>
    expect(() => parseCsv('a,b\n"oops,1')).toThrow(/unterminated/));
});

describe('parseTabular', () => {
  it('reads a Turkish bank export (; delimiter, dd.MM.yyyy, 1.234,56)', () => {
    const csv =
      'Tarih;Dekont No;Açıklama;Karşı Taraf;Referans;Tutar\n18.10.2026;BK-1;HAVALE ACME;Acme A.Ş.;FT1;2.939,79\n24.10.2026;BK-2;EFT;;;-4.093,03\n';
    const s = parseTabular(csv, { defaultCurrency: 'TRY' });
    expect(s.lines).toHaveLength(2);
    expect(s.lines[0]).toMatchObject({
      bookingDate: '2026-10-18',
      amount: '2939.7900',
      externalId: 'BK-1',
      counterparty: 'Acme A.Ş.',
      reference: 'FT1',
    });
    expect(s.lines[1]).toMatchObject({ amount: '-4093.0300', counterparty: '' });
    expect(s.currency).toBe('TRY');
  });

  it('reads an English export with separate debit and credit columns', () => {
    const csv =
      'Date,Description,Debit,Credit\n2026-11-02,Rent,"1,200.00",\n2026-11-03,Invoice 7,,"3,400.50"\n';
    const s = parseTabular(csv, {});
    expect(s.lines.map((l) => l.amount)).toEqual(['-1200.0000', '3400.5000']);
  });

  it('skips zero amounts with a warning and reports the failing row for bad data', () => {
    const ok = parseTabular('date,amount\n2026-11-02,0\n2026-11-03,5', {});
    expect(ok.lines).toHaveLength(1);
    expect(ok.warnings[0]).toMatch(/row 1: zero amount/);
    expect(() => parseTabular('date,amount\n2026-13-45,5', {})).toThrow(/row 1/);
    expect(() => parseTabular('foo,bar\n1,2', {})).toThrow(
      /cannot find a date and an amount column/,
    );
    expect(() => parseTabular('', {})).toThrow(/empty/);
    expect(() => parseTabular('date,amount\n', {})).toThrow(/no transactions/);
  });

  it('parses the shipped sample files completely', () => {
    const dir = join(__dirname, '../../../samples');
    const bank = parseTabular(readFileSync(join(dir, 'bank-part1.csv'), 'utf8'), {
      defaultCurrency: 'TRY',
    });
    expect(bank.lines.length).toBeGreaterThan(50);
    expect(bank.lines.every((l) => l.externalId?.startsWith('BK-'))).toBe(true);
    const ledger = parseTabular(readFileSync(join(dir, 'ledger.csv'), 'utf8'), {
      defaultCurrency: 'TRY',
    });
    expect(ledger.lines.length).toBeGreaterThan(100);
    expect(ledger.lines.every((l) => l.externalId?.startsWith('GL-'))).toBe(true);
  });
});

describe('dedupeKeys', () => {
  const line = (over: Partial<Parameters<typeof dedupeKeys>[0][number]> = {}) => ({
    rowNo: 1,
    bookingDate: '2026-11-03',
    amount: '10.0000',
    description: 'Coffee',
    counterparty: '',
    reference: '',
    ...over,
  });
  it('uses the external id when there is one', () => {
    const [a, b] = dedupeKeys([
      line({ externalId: 'X1', amount: '1.0000' }),
      line({ externalId: 'X1', amount: '2.0000' }),
    ]);
    expect(a).toBe(b);
  });
  it('keeps genuinely identical lines apart but is stable across files', () => {
    const first = dedupeKeys([line(), line()]);
    expect(first[0]).not.toBe(first[1]);
    expect(dedupeKeys([line(), line(), line({ description: 'Tea' })]).slice(0, 2)).toEqual(first);
  });
  it('ignores case and punctuation in the text', () => {
    expect(dedupeKeys([line({ description: 'COFFEE!' })])).toEqual(
      dedupeKeys([line({ description: 'coffee' })]),
    );
  });
});
