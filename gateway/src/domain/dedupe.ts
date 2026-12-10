import { createHash } from 'node:crypto';
import { normText } from './text';
import type { ParsedLine } from './types';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

export const fileHash = (content: string): string => sha(content);

/**
 * A stable identity per line so overlapping statements never double-book:
 * the bank's own id when the file carries one, otherwise a content hash plus an occurrence counter, so two genuinely
 * identical lines on one day stay two lines while a re-exported overlapping file maps to the same keys.
 */
export function dedupeKeys(lines: ParsedLine[]): string[] {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    if (l.externalId) return sha(`ext|${l.externalId}`);
    const base = [
      l.bookingDate,
      l.amount,
      normText(l.description),
      normText(l.counterparty),
      normText(l.reference),
    ].join('|');
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return sha(`${base}|${n}`);
  });
}
