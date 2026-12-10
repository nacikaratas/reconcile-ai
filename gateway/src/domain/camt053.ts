import { XMLParser } from 'fast-xml-parser';
import { parseDate } from './dates';
import { ValidationError } from './errors';
import { fromUnits, parseAmount, toUnits } from './money';
import type { ParsedLine, ParsedStatement } from './types';

type Node = Record<string, unknown>;

const ARRAYS = new Set(['Stmt', 'Ntry', 'Bal', 'TxDtls', 'Ustrd', 'AddtlTxInf']);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false, // keep "0012" and "1.50" as strings: amounts must never pass through a float
  processEntities: false,
  isArray: (name) => ARRAYS.has(name),
});

const asNode = (v: unknown): Node | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Node) : undefined;
const asArray = (v: unknown): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const text = (v: unknown): string => {
  if (typeof v === 'string') return v.trim();
  const n = asNode(v);
  return n && typeof n['#text'] === 'string' ? n['#text'].trim() : '';
};
const dateOf = (v: unknown): string | undefined => {
  const n = asNode(v);
  const raw = text(n?.['Dt']) || text(n?.['DtTm']);
  return raw ? parseDate(raw.slice(0, 10)) : undefined;
};

interface Amount {
  value: string;
  currency: string;
}
function amountOf(v: unknown, label: string): Amount {
  const n = asNode(v);
  const value = text(v);
  const currency = n && typeof n['@_Ccy'] === 'string' ? n['@_Ccy'] : '';
  if (!value || !currency)
    throw new ValidationError(`camt.053: ${label} has no amount or currency`);
  return { value: parseAmount(value, '.'), currency };
}
const signed = (a: Amount, indicator: string): string =>
  indicator === 'DBIT' ? fromUnits(-toUnits(a.value)) : a.value;

/**
 * ISO 20022 camt.053 (bank-to-customer statement). Handles the ISO namespace variants (prefix stripped), signed
 * balances, batch entries with several transaction details, and checks `opening + entries = closing`.
 * DTDs are refused outright: a statement never needs one, and refusing them closes the XXE / entity-expansion class.
 */
export function parseCamt053(xml: string): ParsedStatement[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml))
    throw new ValidationError('camt.053: DOCTYPE/ENTITY declarations are not allowed');
  let doc: Node;
  try {
    doc = parser.parse(xml) as Node;
  } catch (error) {
    throw new ValidationError(
      `camt.053: the file is not well-formed XML (${(error as Error).message})`,
    );
  }
  const root = asNode(doc['Document']);
  const statements = asArray(asNode(root?.['BkToCstmrStmt'])?.['Stmt']);
  if (statements.length === 0)
    throw new ValidationError('camt.053: no BkToCstmrStmt/Stmt element found');
  return statements.map((stmt, i) => parseStatement(asNode(stmt) ?? {}, i + 1));
}

function parseStatement(stmt: Node, index: number): ParsedStatement {
  const acct = asNode(stmt['Acct']);
  const iban = text(asNode(acct?.['Id'])?.['IBAN']) || undefined;
  const statementCurrency = text(acct?.['Ccy']) || undefined;
  const warnings: string[] = [];

  let opening: string | undefined;
  let closing: string | undefined;
  let balanceCurrency: string | undefined;
  for (const bal of asArray(stmt['Bal'])) {
    const b = asNode(bal) ?? {};
    const code = text(asNode(asNode(b['Tp'])?.['CdOrPrtry'])?.['Cd']);
    if (code !== 'OPBD' && code !== 'PRCD' && code !== 'CLBD') continue;
    const amount = amountOf(b['Amt'], `${code} balance`);
    const value = signed(amount, text(b['CdtDbtInd']));
    balanceCurrency = amount.currency;
    if (code === 'CLBD') closing = value;
    else opening = value;
  }

  const lines: ParsedLine[] = [];
  let rowNo = 0;
  for (const entry of asArray(stmt['Ntry'])) {
    const e = asNode(entry) ?? {};
    const status = text(e['Sts']) || text(asNode(e['Sts'])?.['Cd']);
    if (status && status !== 'BOOK') {
      warnings.push(
        `entry ${text(e['AcctSvcrRef']) || '?'} skipped: status ${status} (only BOOK entries are imported)`,
      );
      continue;
    }
    const total = amountOf(e['Amt'], 'Ntry');
    const indicator = text(e['CdtDbtInd']);
    if (indicator !== 'CRDT' && indicator !== 'DBIT')
      throw new ValidationError('camt.053: entry without CdtDbtInd');
    const booking = dateOf(e['BookgDt']);
    if (!booking) throw new ValidationError('camt.053: entry without BookgDt');
    const valueDate = dateOf(e['ValDt']);
    const ref = text(e['AcctSvcrRef']) || text(e['NtryRef']);
    const details = asArray(asNode(e['NtryDtls'])?.['TxDtls']).map((t) => asNode(t) ?? {});

    const build = (
      amount: string,
      detail: Node | undefined,
      externalId: string | undefined,
    ): ParsedLine => {
      rowNo++;
      const parties = asNode(detail?.['RltdPties']);
      const party = asNode(parties?.[indicator === 'CRDT' ? 'Dbtr' : 'Cdtr']);
      const refs = asNode(detail?.['Refs']);
      const end2end = text(refs?.['EndToEndId']);
      const structured = text(
        asNode(asNode(asNode(asNode(detail?.['RmtInf'])?.['Strd'])?.['CdtrRefInf']))?.['Ref'],
      );
      const unstructured = asArray(asNode(detail?.['RmtInf'])?.['Ustrd'])
        .map(text)
        .filter(Boolean)
        .join(' ');
      const additional =
        asArray(detail?.['AddtlTxInf']).map(text).filter(Boolean).join(' ') ||
        text(e['AddtlNtryInf']);
      const line: ParsedLine = {
        rowNo,
        bookingDate: booking,
        amount,
        currency: total.currency,
        description: unstructured || additional,
        counterparty: text(party?.['Nm']),
        reference:
          end2end && end2end !== 'NOTPROVIDED' ? end2end : structured || text(refs?.['InstrId']),
      };
      if (valueDate) line.valueDate = valueDate;
      if (externalId) line.externalId = externalId;
      return line;
    };

    const entryAmount = signed(total, indicator);
    const detailAmounts = details.map((d) => {
      const direct = asNode(d['AmtDtls'])?.['TxAmt']
        ? asNode(asNode(d['AmtDtls'])?.['TxAmt'])?.['Amt']
        : d['Amt'];
      return direct === undefined ? undefined : signed(amountOf(direct, 'TxDtls'), indicator);
    });
    const splittable =
      details.length > 1 &&
      detailAmounts.every((a): a is string => a !== undefined) &&
      detailAmounts.reduce((acc, a) => acc + toUnits(a), 0n) === toUnits(entryAmount);
    if (splittable) {
      details.forEach((d, i) =>
        lines.push(build(detailAmounts[i] as string, d, ref ? `${ref}#${i + 1}` : undefined)),
      );
    } else {
      if (details.length > 1)
        warnings.push(
          `entry ${ref || '?'}: ${details.length} transaction details do not add up to the entry amount; imported as one line`,
        );
      lines.push(build(entryAmount, details[0], ref || undefined));
    }
  }
  if (lines.length === 0)
    throw new ValidationError(`camt.053: statement ${index} has no booked entries`);

  const result: ParsedStatement = { format: 'camt053', lines, warnings };
  if (iban) result.iban = iban;
  const currency = statementCurrency ?? balanceCurrency ?? lines[0]?.currency;
  if (currency) result.currency = currency;
  if (opening !== undefined) result.openingBalance = opening;
  if (closing !== undefined) result.closingBalance = closing;
  return result;
}

/** `opening + sum(lines) == closing`; `undefined` when the file declares no balances to check against. */
export function checkBalance(statement: ParsedStatement): boolean | undefined {
  if (statement.openingBalance === undefined || statement.closingBalance === undefined)
    return undefined;
  const sum = statement.lines.reduce((acc, l) => acc + toUnits(l.amount), 0n);
  return toUnits(statement.openingBalance) + sum === toUnits(statement.closingBalance);
}
