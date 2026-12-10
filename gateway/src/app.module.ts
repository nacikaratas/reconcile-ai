import { DynamicModule, Module } from '@nestjs/common';
import type { Pool } from 'pg';
import { DemoService } from './application/demo-service';
import { ImportService } from './application/import-service';
import { TOKENS } from './application/ports';
import { ReviewService } from './application/review-service';
import type { Config } from './config';
import { HttpMatcherClient } from './infrastructure/matcher-client';
import { PgAccounts } from './infrastructure/pg-accounts';
import { PgImports } from './infrastructure/pg-imports';
import { PgReview } from './infrastructure/pg-review';
import { ReconcileController } from './interface/reconcile.controller';

@Module({})
export class AppModule {
  /** Composition root: the only place where ports are bound to adapters. Tests rebind any token. */
  static register(config: Config, pool: Pool): DynamicModule {
    return {
      module: AppModule,
      controllers: [ReconcileController],
      providers: [
        { provide: TOKENS.config, useValue: config },
        { provide: TOKENS.pool, useValue: pool },
        PgAccounts,
        { provide: TOKENS.accounts, useExisting: PgAccounts },
        { provide: TOKENS.imports, useClass: PgImports },
        { provide: TOKENS.review, useClass: PgReview },
        { provide: TOKENS.matcher, useClass: HttpMatcherClient },
        ImportService,
        ReviewService,
        DemoService,
      ],
    };
  }
}
