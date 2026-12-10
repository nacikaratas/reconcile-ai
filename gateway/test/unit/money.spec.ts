import {
  detectDecimalSeparator,
  fromUnits,
  parseAmount,
  sumAmounts,
  toUnits,
} from '../../src/domain/money';
import { parseDate } from '../../src/domain/dates';

describe('parseAmount', () => {
  it.each([
    ['1.234,56', ',', '1234.5600'],
    ['1,234.56', '.', '1234.5600'],
    ['-2.939,79', ',', '-2939.7900'],
    ['(1,234.50)', '.', '-1234.5000'],
    ['12.5-', '.', '-12.5000'],
    ['TRY 1 234,5', ',', '1234.5000'],
    ['+7', '.', '7.0000'],
    ['0,05', ',', '0.0500'],
    ['1.234.567,89', ',', '1234567.8900'],
  ] as const)('%s (%s) -> %s', (raw, sep, expected) => {
    expect(parseAmount(raw, sep)).toBe(expected);
  });

  it('rejects garbage and more than 4 decimals', () => {
    expect(() => parseAmount('abc', '.')).toThrow(/not a valid amount/);
    expect(() => parseAmount('1.23456', '.')).toThrow(/more than 4 decimals/);
    expect(() => parseAmount('', '.')).toThrow();
  });

  it('never loses precision on large values (no floats)', () => {
    expect(parseAmount('12345678901234.5678', '.')).toBe('12345678901234.5678');
  });
});

describe('minor units', () => {
  it('round-trips and sums exactly', () => {
    expect(fromUnits(toUnits('-0.0500'))).toBe('-0.0500');
    expect(sumAmounts(['0.1000', '0.2000'])).toBe('0.3000');
    expect(sumAmounts([])).toBe('0.0000');
    expect(sumAmounts(['100.00', '-100.00'])).toBe('0.0000');
  });
});

describe('detectDecimalSeparator', () => {
  it('reads a Turkish column', () =>
    expect(detectDecimalSeparator(['2.939,79', '-4.093,03', '100,5'], '.')).toBe(','));
  it('reads an English column', () =>
    expect(detectDecimalSeparator(['2,939.79', '1234.5'], ',')).toBe('.'));
  it('treats repeated lone separators as thousands', () =>
    expect(detectDecimalSeparator(['1.234.567'], ',')).toBe(','));
  it('falls back when only ambiguous values are present', () => {
    expect(detectDecimalSeparator(['1.234', '5.678'], ',')).toBe(',');
    expect(detectDecimalSeparator([], '.')).toBe('.');
  });
});

describe('parseDate', () => {
  it.each([
    ['2026-11-03', '2026-11-03'],
    ['03.11.2026', '2026-11-03'],
    ['3/11/2026', '2026-11-03'],
    ['03-11-2026', '2026-11-03'],
    ['20261103', '2026-11-03'],
    ['2026-11-03T22:30:00+03:00', '2026-11-03'],
  ])('%s', (raw, expected) => expect(parseDate(raw)).toBe(expected));

  it('rejects impossible and unknown dates', () => {
    expect(() => parseDate('31.02.2026')).toThrow(/calendar/);
    expect(() => parseDate('yesterday')).toThrow(/unrecognised/);
  });
  it('is timezone independent (no JS Date round trip)', () => {
    const tz = process.env.TZ;
    process.env.TZ = 'Pacific/Kiritimati';
    expect(parseDate('01.01.2026')).toBe('2026-01-01');
    process.env.TZ = tz;
  });
});
