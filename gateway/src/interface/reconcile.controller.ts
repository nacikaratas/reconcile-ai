import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseIntPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { DemoService } from '../application/demo-service';
import { ImportService } from '../application/import-service';
import { TOKENS, type AccountsPort, type ImportPort } from '../application/ports';
import { ReviewService } from '../application/review-service';
import { ValidationError } from '../domain/errors';
import type { Config } from '../config';
import {
  createAccountSchema,
  decisionSchema,
  groupQuerySchema,
  ledgerJsonSchema,
  manualMatchSchema,
  parse,
  unmatchedQuerySchema,
} from './schemas';

const TEXT_BODY = { schema: { type: 'string' as const }, description: 'The raw file content' };

@ApiTags('reconcile-ai')
@Controller()
export class ReconcileController {
  constructor(
    @Inject(TOKENS.accounts) private readonly accounts: AccountsPort,
    @Inject(TOKENS.imports) private readonly importRepo: ImportPort,
    @Inject(TOKENS.config) private readonly config: Config,
    private readonly imports: ImportService,
    private readonly review: ReviewService,
    private readonly demo: DemoService,
  ) {}

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  @Post('accounts')
  @ApiOperation({ summary: 'Create a bank account to reconcile' })
  createAccount(@Body() body: unknown) {
    return this.accounts.create(parse(createAccountSchema, body));
  }

  @Get('accounts')
  listAccounts() {
    return this.accounts.list();
  }

  @Get('accounts/:id/summary')
  @ApiOperation({ summary: 'Counts, open amounts, groups by status and tier, last run' })
  summary(@Param('id', ParseIntPipe) id: number) {
    return this.review.summary(id);
  }

  @Post('accounts/:id/statements')
  @ApiOperation({
    summary:
      'Import a bank statement: CSV or ISO 20022 camt.053 (auto-detected). Re-importing is a no-op.',
  })
  @ApiConsumes('text/csv', 'application/xml', 'text/plain')
  @ApiBody(TEXT_BODY)
  importStatement(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: unknown,
    @Query('filename') filename?: string,
  ) {
    if (typeof body !== 'string' || body.trim() === '') {
      throw new ValidationError(
        'send the file content as the raw request body with Content-Type text/csv or application/xml',
      );
    }
    return this.imports.importStatement(id, filename?.slice(0, 200) || 'upload', body);
  }

  @Get('accounts/:id/statements')
  async listStatements(@Param('id', ParseIntPipe) id: number) {
    await this.accounts.get(id);
    return this.importRepo.listStatements(id);
  }

  @Post('accounts/:id/ledger')
  @ApiOperation({ summary: 'Import ledger entries: raw CSV body, or JSON {"entries": [...]}' })
  @ApiConsumes('text/csv', 'application/json')
  importLedger(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    if (typeof body === 'string') {
      if (body.trim() === '') throw new ValidationError('empty body');
      return this.imports.importLedger(id, { csv: body });
    }
    return this.imports.importLedger(id, parse(ledgerJsonSchema, body));
  }

  @Post('accounts/:id/reconcile')
  @HttpCode(200)
  @ApiOperation({ summary: 'Run the tiered matching engine on everything still unmatched' })
  reconcile(@Param('id', ParseIntPipe) id: number) {
    return this.review.reconcile(id);
  }

  @Get('accounts/:id/groups')
  @ApiOperation({
    summary: 'Match groups with their bank lines and ledger entries (lowest confidence first)',
  })
  groups(@Param('id', ParseIntPipe) id: number, @Query() query: unknown) {
    return this.review.groups(id, parse(groupQuerySchema, query));
  }

  @Get('accounts/:id/unmatched')
  unmatched(@Param('id', ParseIntPipe) id: number, @Query() query: unknown) {
    const q = parse(unmatchedQuerySchema, query);
    return this.review.unmatched(id, q.side, q.limit, q.offset);
  }

  @Post('accounts/:id/manual-match')
  @ApiOperation({
    summary: 'Match lines by hand (1-1, 1-N, N-1); the database refuses an unbalanced group',
  })
  manualMatch(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const b = parse(manualMatchSchema, body);
    return this.review.manualMatch(id, b.bankIds, b.ledgerIds, b.by);
  }

  @Get('groups/:id')
  group(@Param('id', ParseIntPipe) id: number) {
    return this.review.group(id);
  }

  @Post('groups/:id/approve')
  @HttpCode(200)
  approve(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    return this.review.approve(id, parse(decisionSchema, body ?? {}).by);
  }

  @Post('groups/:id/reject')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Reject (or unmatch) a group: lines are released and the pair is never proposed again',
  })
  reject(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    return this.review.reject(id, parse(decisionSchema, body ?? {}).by);
  }

  @Get('bank-transactions/:id/suggestions')
  @ApiOperation({
    summary: 'Nearest unmatched ledger entries by embedding similarity (pgvector HNSW)',
  })
  bankSuggestions(@Param('id', ParseIntPipe) id: number) {
    return this.review.suggestions('bank', id);
  }

  @Get('ledger-entries/:id/suggestions')
  ledgerSuggestions(@Param('id', ParseIntPipe) id: number) {
    return this.review.suggestions('ledger', id);
  }

  @Post('demo/seed')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Load the sample month (CSV + camt.053 + ledger) and optionally reconcile it',
  })
  async seed(@Query('reconcile') reconcile?: string) {
    if (!this.config.DEMO_ENABLED)
      throw new ValidationError('demo seeding is disabled (DEMO_ENABLED=false)');
    return this.demo.seed(reconcile !== 'false');
  }
}
