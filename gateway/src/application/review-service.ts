import { Inject, Injectable } from '@nestjs/common';
import { NotFoundError, ValidationError } from '../domain/errors';
import type { GroupView, MatcherRun, Summary } from './models';
import {
  TOKENS,
  type AccountsPort,
  type GroupFilter,
  type MatcherPort,
  type ReviewPort,
} from './ports';

const MAX_MANUAL_LINES = 50;

@Injectable()
export class ReviewService {
  constructor(
    @Inject(TOKENS.accounts) private readonly accounts: AccountsPort,
    @Inject(TOKENS.review) private readonly review: ReviewPort,
    @Inject(TOKENS.matcher) private readonly matcher: MatcherPort,
  ) {}

  async reconcile(accountId: number): Promise<MatcherRun> {
    await this.accounts.get(accountId);
    return this.matcher.run(accountId);
  }

  async summary(accountId: number): Promise<Summary> {
    await this.accounts.get(accountId);
    return this.review.summary(accountId);
  }

  async groups(accountId: number, filter: GroupFilter) {
    await this.accounts.get(accountId);
    return this.review.listGroups(accountId, filter);
  }

  async group(groupId: number): Promise<GroupView> {
    const found = await this.review.getGroup(groupId);
    if (!found) throw new NotFoundError(`match group ${groupId} not found`);
    return found;
  }

  async unmatched(accountId: number, side: 'bank' | 'ledger', limit: number, offset: number) {
    await this.accounts.get(accountId);
    return this.review.unmatched(accountId, side, limit, offset);
  }

  suggestions(side: 'bank' | 'ledger', lineId: number) {
    return this.review.suggestions(side, lineId);
  }

  approve(groupId: number, by: string) {
    return this.review.approve(groupId, by);
  }

  /** Rejecting (or unmatching) releases the lines and remembers the pair so the engine never proposes it again. */
  reject(groupId: number, by: string) {
    return this.review.reject(groupId, by);
  }

  async manualMatch(
    accountId: number,
    bankIds: number[],
    ledgerIds: number[],
    by: string,
  ): Promise<GroupView> {
    await this.accounts.get(accountId);
    if (bankIds.length === 0 || ledgerIds.length === 0)
      throw new ValidationError('pick at least one bank line and one ledger entry');
    if (bankIds.length > 1 && ledgerIds.length > 1)
      throw new ValidationError('only 1-1, 1-N and N-1 matches are allowed');
    if (bankIds.length + ledgerIds.length > MAX_MANUAL_LINES)
      throw new ValidationError(`at most ${MAX_MANUAL_LINES} lines per match`);
    if (new Set(bankIds).size !== bankIds.length || new Set(ledgerIds).size !== ledgerIds.length)
      throw new ValidationError('duplicate ids');
    return this.review.manualMatch(accountId, bankIds, ledgerIds, by);
  }
}
