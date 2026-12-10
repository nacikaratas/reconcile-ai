import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { Pool } from 'pg';
import { AppModule } from './app.module';
import type { Config } from './config';
import { DomainExceptionFilter } from './interface/http-exception.filter';

export async function createApp(config: Config, pool: Pool): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(config, pool), {
    bodyParser: false,
    logger: ['error', 'warn', 'log'],
  });
  configureApp(app, config);
  return app;
}

/** Shared by production bootstrap and e2e tests. */
export function configureApp(app: NestExpressApplication, config: Config): void {
  const limit = `${config.MAX_UPLOAD_MB}mb`;
  app.useBodyParser('json', { limit });
  app.useBodyParser('text', { limit, type: ['text/*', 'application/xml'] });
  app.enableCors({ origin: config.CORS_ORIGINS.split(',').map((o) => o.trim()) });
  app.useGlobalFilters(new DomainExceptionFilter());
  const doc = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('reconcile-ai gateway')
      .setDescription(
        'Import bank statements (CSV, camt.053) and ledger entries, run the matching engine, review the results.',
      )
      .setVersion('1.0.0')
      .build(),
  );
  SwaggerModule.setup('docs', app, doc);
}
