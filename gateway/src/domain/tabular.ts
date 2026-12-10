import { parseCsv, detectDelimiter } from './csv';
import { parseDate } from './dates';
import { ValidationError } from './errors';
import {
  detectDecimalSeparator,
  fromUnits,
  parseAmount,
  toUnits,
  type DecimalSeparator,
} from './money';
import { normText } from './text';
import type { ParsedLine, ParsedStatement } from './types';

type Field =
  | 'date'
  | 'valueDate'
  | 'description'
  | 'counterparty'
  | 'reference'
  | 'externalId'
  | 'amount'
  | 'debit'
  | 'credit'
  | 'currency';

/** Header synonyms (already folded by normText): Turkish bank exports, English exports, and our own ledger format. */
const SYNONYMS: Record<Field, string[]> = {
  date: ['date', 'tarih', 'booking date', 'islem tarihi', 'posting date', 'booked'],
  valueDate: ['value date', 'valor', 'valor tarihi', 'valuedate'],
  description: [
    'description',
    'aciklama',
    'narrative',
    'details',
    'memo',
    'remittance information',
    'text',
  ],
  counterparty: [
    'counterparty',
    'karsi taraf',
    'alici gonderen',
    'name',
    'beneficiary',
    'payee',
    'unvan',
    'party',
    'vendor',
    'customer',
  ],
  reference: [
    'reference',
    'referans',
    'end to end id',
    'e2e',
    'invoice',
    'invoice no',
    'fatura no',
    'ref',
  ],
  externalId: [
    'dekont no',
    'islem no',
    'transaction id',
    'id',
    'document no',
    'document id',
    'doc no',
    'voucher',
    'fis no',
    'bank reference',
  ],
  amount: ['amount', 'tutar', 'islem tutari', 'amount try'],
  debit: ['debit', 'borc', 'cikis', 'withdrawal'],
  credit: ['credit', 'alacak', 'giris', 'deposit'],
  currency: ['currency', 'para birimi', 'doviz', 'ccy'],
};

export interface TabularOptions {
  /** Used when the file has no currency column. */
  defaultCurrency?: string;
}

function mapHeaders(header: string[]): Partial<Record<Field, number>> {
  const normalised = header.map(normText);
  const found: Partial<Record<Field, number>> = {};
  (Object.keys(SYNONYMS) as Field[]).forEach((field) => {
    const idx = normalised.findIndex((h) => SYNONYMS[field].includes(h));
    if (idx >= 0) found[field] = idx;
  });
  return found;
}

/** Generic "one row = one line" CSV reader shared by bank statement exports and ledger exports. */
export function parseTabular(text: string, options: TabularOptions): ParsedStatement {
  const delimiter = detectDelimiter(text.replace(/^\uFEFF/, ''));
  const rows = parseCsv(text, delimiter);
  const [header, ...body] = rows;
  if (!header) throw new ValidationError('the file is empty');
  const cols = mapHeaders(header);
  const hasAmount =
    cols.amount !== undefined || (cols.debit !== undefined && cols.credit !== undefined);
  if (cols.date === undefined || !hasAmount) {
    throw new ValidationError(
      `cannot find a date and an amount column (need e.g. "Tarih"/"date" and "Tutar"/"amount" or debit+credit); header was: ${header.join(' | ')}`,
    );
  }
  const cell = (row: string[], field: Field): string => {
    const idx = cols[field];
    return idx === undefined ? '' : (row[idx] ?? '').trim();
  };
  const amountColumns = (['amount', 'debit', 'credit'] as const).flatMap((f) =>
    body.map((r) => cell(r, f)).filter(Boolean),
  );
  const separator: DecimalSeparator = detectDecimalSeparator(
    amountColumns,
    delimiter === ';' ? ',' : '.',
  );

  const lines: ParsedLine[] = [];
  const warnings: string[] = [];
  body.forEach((row, i) => {
    const rowNo = i + 1;
    try {
      let amount: string;
      if (cols.amount !== undefined && cell(row, 'amount') !== '')
        amount = parseAmount(cell(row, 'amount'), separator);
      else {
        const credit = cell(row, 'credit')
          ? toUnits(parseAmount(cell(row, 'credit'), separator))
          : 0n;
        const debit = cell(row, 'debit') ? toUnits(parseAmount(cell(row, 'debit'), separator)) : 0n;
        amount = fromUnits(credit - debit);
      }
      if (toUnits(amount) === 0n) {
        warnings.push(`row ${rowNo}: zero amount skipped`);
        return;
      }
      const line: ParsedLine = {
        rowNo,
        bookingDate: parseDate(cell(row, 'date')),
        amount,
        description: cell(row, 'description'),
        counterparty: cell(row, 'counterparty'),
        reference: cell(row, 'reference'),
      };
      if (cell(row, 'valueDate')) line.valueDate = parseDate(cell(row, 'valueDate'));
      if (cell(row, 'externalId')) line.externalId = cell(row, 'externalId');
      const currency = cell(row, 'currency').toUpperCase();
      if (currency) line.currency = currency;
      lines.push(line);
    } catch (error) {
      if (error instanceof ValidationError)
        throw new ValidationError(`row ${rowNo}: ${error.message}`);
      throw error;
    }
  });
  if (lines.length === 0) throw new ValidationError('the file contains no transactions');
  const result: ParsedStatement = { format: 'csv', lines, warnings };
  if (options.defaultCurrency) result.currency = options.defaultCurrency;
  return result;
}
