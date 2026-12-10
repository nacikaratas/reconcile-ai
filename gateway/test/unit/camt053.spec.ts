import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBalance, parseCamt053 } from '../../src/domain/camt053';

const wrap = (stmt: string) =>
  `<?xml version="1.0"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><Stmt><Id>1</Id>${stmt}</Stmt></BkToCstmrStmt></Document>`;
const bal = (cd: string, amt: string, ind: string) =>
  `<Bal><Tp><CdOrPrtry><Cd>${cd}</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${amt}</Amt><CdtDbtInd>${ind}</CdtDbtInd><Dt><Dt>2026-11-01</Dt></Dt></Bal>`;
const entry = (amt: string, ind: string, extra = '') =>
  `<Ntry><Amt Ccy="EUR">${amt}</Amt><CdtDbtInd>${ind}</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>2026-11-02</Dt></BookgDt><AcctSvcrRef>R1</AcctSvcrRef>${extra}</Ntry>`;

describe('parseCamt053', () => {
  it('parses signs, parties, references and remittance text; verifies the balance', () => {
    const xml = wrap(
      `<Acct><Id><IBAN>DE89370400440532013000</IBAN></Id><Ccy>EUR</Ccy></Acct>${bal('OPBD', '1000.00', 'CRDT')}${bal('CLBD', '1250.50', 'CRDT')}` +
        entry(
          '300.50',
          'CRDT',
          '<NtryDtls><TxDtls><Refs><EndToEndId>INV-7</EndToEndId></Refs><RltdPties><Dbtr><Nm>Acme GmbH</Nm></Dbtr></RltdPties><RmtInf><Ustrd>Invoice 7</Ustrd><Ustrd>thanks</Ustrd></RmtInf></TxDtls></NtryDtls>',
        ) +
        entry(
          '50.00',
          'DBIT',
          '<NtryDtls><TxDtls><RltdPties><Cdtr><Nm>Office Depot</Nm></Cdtr></RltdPties></TxDtls></NtryDtls>',
        ),
    );
    const [s] = parseCamt053(xml);
    expect(s).toBeDefined();
    expect(s!.iban).toBe('DE89370400440532013000');
    expect(s!.currency).toBe('EUR');
    expect(s!.lines).toMatchObject([
      {
        amount: '300.5000',
        counterparty: 'Acme GmbH',
        reference: 'INV-7',
        description: 'Invoice 7 thanks',
        externalId: 'R1',
        bookingDate: '2026-11-02',
      },
      { amount: '-50.0000', counterparty: 'Office Depot' },
    ]);
    expect(checkBalance(s!)).toBe(true);
  });

  it('detects a statement whose balances do not add up', () => {
    const [s] = parseCamt053(
      wrap(
        `${bal('OPBD', '1000.00', 'CRDT')}${bal('CLBD', '999.00', 'CRDT')}${entry('300.50', 'CRDT')}`,
      ),
    );
    expect(checkBalance(s!)).toBe(false);
  });

  it('has no balance verdict when the file declares none; negative (DBIT) balances are signed', () => {
    const [s] = parseCamt053(wrap(entry('1.00', 'CRDT')));
    expect(checkBalance(s!)).toBeUndefined();
    const [t] = parseCamt053(
      wrap(
        `${bal('OPBD', '10.00', 'DBIT')}${bal('CLBD', '5.00', 'CRDT')}${entry('15.00', 'CRDT')}`,
      ),
    );
    expect(t!.openingBalance).toBe('-10.0000');
    expect(checkBalance(t!)).toBe(true);
  });

  it('splits a batch entry into its transaction details when they add up, else keeps one line with a warning', () => {
    const detail = (amt: string, n: string) =>
      `<TxDtls><Amt Ccy="EUR">${amt}</Amt><RltdPties><Dbtr><Nm>${n}</Nm></Dbtr></RltdPties></TxDtls>`;
    const [ok] = parseCamt053(
      wrap(
        entry(
          '30.00',
          'CRDT',
          `<NtryDtls>${detail('10.00', 'A')}${detail('20.00', 'B')}</NtryDtls>`,
        ),
      ),
    );
    expect(ok!.lines.map((l) => [l.amount, l.counterparty, l.externalId])).toEqual([
      ['10.0000', 'A', 'R1#1'],
      ['20.0000', 'B', 'R1#2'],
    ]);
    const [bad] = parseCamt053(
      wrap(
        entry(
          '30.00',
          'CRDT',
          `<NtryDtls>${detail('10.00', 'A')}${detail('5.00', 'B')}</NtryDtls>`,
        ),
      ),
    );
    expect(bad!.lines).toHaveLength(1);
    expect(bad!.warnings[0]).toMatch(/do not add up/);
  });

  it('imports only booked entries', () => {
    const pending = entry('9.00', 'CRDT').replace('BOOK', 'PDNG');
    const [s] = parseCamt053(wrap(entry('1.00', 'CRDT') + pending));
    expect(s!.lines).toHaveLength(1);
    expect(s!.warnings[0]).toMatch(/PDNG/);
  });

  it('refuses DTDs and entities (XXE, billion laughs), malformed XML and non-camt documents', () => {
    const evil =
      '<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x SYSTEM "file:///etc/passwd">]><Document><BkToCstmrStmt><Stmt/></BkToCstmrStmt></Document>';
    expect(() => parseCamt053(evil)).toThrow(/DOCTYPE/);
    expect(() => parseCamt053('<Document><oops></Document>')).toThrow(
      /not well-formed|no BkToCstmrStmt/,
    );
    expect(() => parseCamt053('<Foo/>')).toThrow(/no BkToCstmrStmt/);
    expect(() => parseCamt053(wrap(bal('OPBD', '1.00', 'CRDT')))).toThrow(/no booked entries/);
    expect(() => parseCamt053(wrap(entry('1.00', 'XXXX')))).toThrow(/CdtDbtInd/);
  });

  it('parses the shipped camt.053 sample and its balance is consistent', () => {
    const xml = readFileSync(join(__dirname, '../../../samples/bank-part2.camt053.xml'), 'utf8');
    const [s] = parseCamt053(xml);
    expect(s!.iban).toBe('TR330006100519786457841326');
    expect(s!.lines.length).toBeGreaterThan(50);
    expect(checkBalance(s!)).toBe(true);
    expect(s!.lines.every((l) => l.externalId?.startsWith('BK-'))).toBe(true);
  });
});
