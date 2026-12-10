import { ValidationError } from './errors';

/** Money is NUMERIC(20,4) in the database and a decimal *string* here; arithmetic uses BigInt minor units. */
export const SCALE = 4;
const UNIT = 10n ** BigInt(SCALE);

export type DecimalSeparator = ',' | '.';

/**
 * Decide the decimal separator of a whole column from the unambiguous values in it: a value with both separators
 * ("1.234,56") is decided by whichever comes last; a lone separator followed by 1-2 digits is a decimal point.
 * A lone "1.234" is ambiguous and says nothing; if the evidence ties, `fallback` (the delimiter's convention) wins.
 */
export function detectDecimalSeparator(
  values: string[],
  fallback: DecimalSeparator,
): DecimalSeparator {
  const votes: Record<DecimalSeparator, number> = { ',': 0, '.': 0 };
  for (const raw of values) {
    const v = raw.replace(/[^\d.,]/g, '');
    const lastComma = v.lastIndexOf(',');
    const lastDot = v.lastIndexOf('.');
    if (lastComma >= 0 && lastDot >= 0) votes[lastComma > lastDot ? ',' : '.']++;
    else if (/[.,]\d{1,2}$/.test(v)) votes[lastComma >= 0 ? ',' : '.']++;
    else if (lastComma >= 0 && v.indexOf(',') !== lastComma)
      votes['.']++; // "1,234,567": commas are thousands
    else if (lastDot >= 0 && v.indexOf('.') !== lastDot) votes[',']++;
  }
  if (votes[','] === votes['.']) return fallback;
  return votes[','] > votes['.'] ? ',' : '.';
}

/** Parse "1.234,56", "(1,234.50)", "-12", "12.5-" or "TRY 1 234,5" into a normalised decimal string ("1234.5600"). */
export function parseAmount(raw: string, separator: DecimalSeparator): string {
  let s = raw.replace(/[\s\u00a0]/g, '').replace(/[A-Za-z₺€$£]/g, '');
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.endsWith('-')) {
    negative = !negative;
    s = s.slice(0, -1);
  }
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  const thousands = separator === ',' ? '.' : ',';
  s = s.split(thousands).join('');
  if (separator === ',') s = s.replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(s)) throw new ValidationError(`not a valid amount: "${raw}"`);
  const [whole = '0', frac = ''] = s.split('.');
  if (frac.replace(/0+$/, '').length > SCALE)
    throw new ValidationError(`amount has more than ${SCALE} decimals: "${raw}"`);
  const units = BigInt(whole) * UNIT + BigInt(frac.padEnd(SCALE, '0').slice(0, SCALE));
  return fromUnits(negative ? -units : units);
}

export function toUnits(amount: string): bigint {
  const negative = amount.startsWith('-');
  const [whole = '0', frac = ''] = amount.replace('-', '').split('.');
  const units = BigInt(whole) * UNIT + BigInt(frac.padEnd(SCALE, '0').slice(0, SCALE));
  return negative ? -units : units;
}

export function fromUnits(units: bigint): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const whole = abs / UNIT;
  const frac = (abs % UNIT).toString().padStart(SCALE, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

export function sumAmounts(amounts: string[]): string {
  return fromUnits(amounts.reduce((acc, a) => acc + toUnits(a), 0n));
}
