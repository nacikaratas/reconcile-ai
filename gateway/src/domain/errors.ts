/** Domain errors carry a stable `code`; the HTTP layer maps them to status codes in one place. */
export class DomainError extends Error {
  constructor(
    message: string,
    readonly code: 'validation' | 'not_found' | 'conflict' | 'unavailable',
  ) {
    super(message);
    this.name = new.target.name;
  }
}
export class ValidationError extends DomainError {
  constructor(message: string) {
    super(message, 'validation');
  }
}
export class NotFoundError extends DomainError {
  constructor(message: string) {
    super(message, 'not_found');
  }
}
export class ConflictError extends DomainError {
  constructor(message: string) {
    super(message, 'conflict');
  }
}
export class UnavailableError extends DomainError {
  constructor(message: string) {
    super(message, 'unavailable');
  }
}
