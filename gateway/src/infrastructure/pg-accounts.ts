import { Injectable, Inject } from '@nestjs/common';
import type { Pool } from 'pg';
import { ConflictError, NotFoundError } from '../domain/errors';
import type { Account } from '../application/models';
import { TOKENS, type AccountsPort } from '../application/ports';

interface Row {
  id: number;
  name: string;
  iban: string | null;
  currency: string;
  created_at: Date;
}
const toAccount = (r: Row): Account => ({
  id: r.id,
  name: r.name,
  iban: r.iban,
  currency: r.currency,
  createdAt: r.created_at.toISOString(),
});

@Injectable()
export class PgAccounts implements AccountsPort {
  constructor(@Inject(TOKENS.pool) private readonly pool: Pool) {}

  async create(input: { name: string; iban?: string; currency: string }): Promise<Account> {
    try {
      const { rows } = await this.pool.query<Row>(
        'INSERT INTO bank_accounts (name, iban, currency) VALUES ($1, $2, $3) RETURNING *',
        [input.name, input.iban ?? null, input.currency],
      );
      return toAccount(rows[0] as Row);
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        throw new ConflictError(`an account with IBAN ${input.iban} already exists`);
      throw error;
    }
  }

  async list(): Promise<Account[]> {
    const { rows } = await this.pool.query<Row>('SELECT * FROM bank_accounts ORDER BY id');
    return rows.map(toAccount);
  }

  async get(id: number): Promise<Account> {
    const { rows } = await this.pool.query<Row>('SELECT * FROM bank_accounts WHERE id = $1', [id]);
    if (!rows[0]) throw new NotFoundError(`account ${id} not found`);
    return toAccount(rows[0]);
  }

  async findByName(name: string): Promise<Account | undefined> {
    const { rows } = await this.pool.query<Row>(
      'SELECT * FROM bank_accounts WHERE name = $1 ORDER BY id LIMIT 1',
      [name],
    );
    return rows[0] ? toAccount(rows[0]) : undefined;
  }

  async adoptIban(id: number, iban: string): Promise<void> {
    try {
      await this.pool.query('UPDATE bank_accounts SET iban = $2 WHERE id = $1 AND iban IS NULL', [
        id,
        iban,
      ]);
    } catch (error) {
      if ((error as { code?: string }).code !== '23505') throw error; // another account already owns this IBAN: leave unset
    }
  }
}
