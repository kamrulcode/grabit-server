// Application error carrying an HTTP status code, thrown by services and middleware.
// Normalized into the standard response envelope by the global error handler (docs/03 §5.2, docs/08 §1).

export class AppError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 500) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
  }
}
