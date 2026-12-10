import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { DomainError } from '../domain/errors';

const STATUS = { validation: 422, not_found: 404, conflict: 409, unavailable: 502 } as const;

@Catch()
export class DomainExceptionFilter implements ExceptionFilter {
  private readonly log = new Logger('http');

  catch(error: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (error instanceof DomainError) {
      res.status(STATUS[error.code]).json({ error: error.code, message: error.message });
    } else if (error instanceof HttpException) {
      res.status(error.getStatus()).json({ error: 'http', message: error.message });
    } else {
      this.log.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
      res.status(500).json({ error: 'internal', message: 'internal server error' });
    }
  }
}
