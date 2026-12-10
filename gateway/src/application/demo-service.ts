import { Inject, Injectable } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NotFoundError } from '../domain/errors';
import type { Config } from '../config';
import { ImportService } from './import-service';
import { ReviewService } from './review-service';
import { TOKENS, type AccountsPort } from './ports';

export const DEMO_ACCOUNT = 'Demo TRY account';

/** Loads the shipped sample month (CSV + camt.053 + ledger CSV) through the same import path a user would use. */
@Injectable()
export class DemoService {
  constructor(
    @Inject(TOKENS.config) private readonly config: Config,
    @Inject(TOKENS.accounts) private readonly accounts: AccountsPort,
    private readonly imports: ImportService,
    private readonly review: ReviewService,
  ) {}

  async seed(reconcile: boolean) {
    const read = async (name: string) => {
      try {
        return await readFile(join(this.config.SAMPLES_DIR, name), 'utf8');
      } catch {
        throw new NotFoundError(`sample file ${name} not found in ${this.config.SAMPLES_DIR}`);
      }
    };
    const account =
      (await this.accounts.findByName(DEMO_ACCOUNT)) ??
      (await this.accounts.create({ name: DEMO_ACCOUNT, currency: 'TRY' }));
    const csv = await this.imports.importStatement(
      account.id,
      'bank-part1.csv',
      await read('bank-part1.csv'),
    );
    const camt = await this.imports.importStatement(
      account.id,
      'bank-part2.camt053.xml',
      await read('bank-part2.camt053.xml'),
    );
    const ledger = await this.imports.importLedger(account.id, { csv: await read('ledger.csv') });
    const run = reconcile ? await this.review.reconcile(account.id) : null;
    return { account, imports: { csv, camt, ledger }, run };
  }
}
