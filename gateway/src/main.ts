import 'reflect-metadata';
import { resolve } from 'node:path';
import { loadConfig } from './config';
import { createApp } from './create-app';
import { createPool, migrate } from './infrastructure/pool';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.DATABASE_URL);
  await migrate(pool, config.MIGRATIONS_DIR ?? resolve(__dirname, '../../db/migrations'));
  const app = await createApp(config, pool);
  await app.listen(config.PORT);
  console.log(`gateway listening on :${config.PORT} (Swagger UI at /docs)`);
}

bootstrap().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
