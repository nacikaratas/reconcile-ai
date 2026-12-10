import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, types } from 'pg';

// `date` stays a plain 'YYYY-MM-DD' string (a JS Date would shift the day with the server timezone) and bigint ids
// become numbers (they are far below 2^53). NUMERIC is left as a string: money never becomes a float.
types.setTypeParser(1082, (v) => v);
types.setTypeParser(20, (v) => Number(v));

export function createPool(connectionString: string): Pool {
  return new Pool({ connectionString, max: 10 });
}

const LOCK_KEY = 726_010; // same key as the matcher's migration runner: whichever service starts first migrates

/** Versioned SQL files in db/migrations, applied once, in order, each in a transaction. */
export async function migrate(pool: Pool, directory: string): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set(
      (await client.query<{ version: string }>('SELECT version FROM schema_migrations')).rows.map(
        (r) => r.version,
      ),
    );
    for (const file of readdirSync(directory)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      const version = file.replace(/\.sql$/, '');
      if (done.has(version)) continue;
      await client.query('BEGIN');
      try {
        await client.query(readFileSync(join(directory, file), 'utf8'));
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      applied.push(version);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
  return applied;
}
