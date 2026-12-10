import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { AppModule } from '../../src/app.module';
import { TOKENS } from '../../src/application/ports';
import type { MatcherPort } from '../../src/application/ports';
import type { MatcherRun } from '../../src/application/models';
import { loadConfig } from '../../src/config';
import { configureApp } from '../../src/create-app';
import { createPool, migrate } from '../../src/infrastructure/pool';
import { DomainExceptionFilter } from '../../src/interface/http-exception.filter';

process.env.TESTCONTAINERS_RYUK_DISABLED ??= 'true';

export interface Stack {
  app: NestExpressApplication;
  pool: Pool;
  matcher: { run: jest.Mock<Promise<MatcherRun>, [number]> };
  stop(): Promise<void>;
}

export const EMPTY_RUN: MatcherRun = {
  run_id: 1,
  embedded: 0,
  tiers: [],
  unmatched_bank: 0,
  unmatched_ledger: 0,
};

export async function startStack(): Promise<Stack> {
  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer(
    'pgvector/pgvector:pg16',
  )
    .withDatabase('reconcile')
    .withUsername('postgres')
    .withPassword('postgres')
    .start();
  const url = container.getConnectionUri();
  const config = loadConfig({
    DATABASE_URL: url,
    SAMPLES_DIR: resolve(__dirname, '../../../samples'),
  });
  const pool = createPool(url);
  await migrate(pool, resolve(__dirname, '../../../db/migrations'));
  const matcher = { run: jest.fn<Promise<MatcherRun>, [number]>().mockResolvedValue(EMPTY_RUN) };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register(config, pool)] })
    .overrideProvider(TOKENS.matcher)
    .useValue(matcher satisfies MatcherPort)
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
  configureApp(app, config);
  app.useGlobalFilters(new DomainExceptionFilter());
  await app.init();
  return {
    app,
    pool,
    matcher,
    async stop() {
      await app.close();
      await pool.end();
      await container.stop();
    },
  };
}

export async function resetDb(pool: Pool): Promise<void> {
  await pool.query(
    'TRUNCATE match_rejections, bank_transactions, ledger_entries, match_groups, match_runs, statements, bank_accounts RESTART IDENTITY CASCADE',
  );
}
