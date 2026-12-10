import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, UnavailableError } from '../domain/errors';
import type { MatcherRun } from '../application/models';
import { TOKENS, type MatcherPort } from '../application/ports';
import type { Config } from '../config';

const RUN_TIMEOUT_MS = 120_000;

@Injectable()
export class HttpMatcherClient implements MatcherPort {
  constructor(@Inject(TOKENS.config) private readonly config: Config) {}

  async run(accountId: number): Promise<MatcherRun> {
    let response: Response;
    try {
      response = await fetch(`${this.config.MATCHER_URL}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ account_id: accountId }),
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      });
    } catch (error) {
      throw new UnavailableError(`matcher service unreachable: ${(error as Error).message}`);
    }
    if (response.status === 409)
      throw new ConflictError('a reconciliation is already running for this account');
    if (!response.ok) throw new UnavailableError(`matcher service answered ${response.status}`);
    return (await response.json()) as MatcherRun;
  }
}
