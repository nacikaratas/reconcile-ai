import { z } from 'zod';
import { ValidationError } from '../domain/errors';

export const createAccountSchema = z.object({
  name: z.string().trim().min(1).max(120),
  iban: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/, 'not an IBAN')
    .optional(),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, 'use an ISO 4217 code such as TRY'),
});

const decimal = z
  .string()
  .regex(/^-?\d{1,16}(\.\d{1,4})?$/, 'amount must be a decimal string with at most 4 decimals');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD');

export const ledgerJsonSchema = z.object({
  entries: z
    .array(
      z.object({
        externalId: z.string().max(80).optional(),
        date: isoDate,
        amount: decimal.refine((a) => Number(a) !== 0, 'amount must not be zero'),
        currency: z.string().length(3).optional(),
        description: z.string().max(500).default(''),
        counterparty: z.string().max(200).default(''),
        reference: z.string().max(100).default(''),
      }),
    )
    .min(1)
    .max(20_000),
});

export const groupQuerySchema = z.object({
  status: z.enum(['auto_matched', 'pending_review', 'approved', 'rejected']).optional(),
  tier: z.enum(['exact', 'amount_date', 'fuzzy', 'split', 'embedding', 'llm', 'manual']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const unmatchedQuerySchema = z.object({
  side: z.enum(['bank', 'ledger']),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export const decisionSchema = z
  .object({ by: z.string().trim().min(1).max(80).default('analyst') })
  .default({});

export const manualMatchSchema = z.object({
  bankIds: z.array(z.number().int().positive()).min(1),
  ledgerIds: z.array(z.number().int().positive()).min(1),
  by: z.string().trim().min(1).max(80).default('analyst'),
});

export function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ValidationError(
      result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    );
  }
  return result.data;
}
