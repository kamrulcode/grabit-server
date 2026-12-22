// Application error carrying an HTTP status code, thrown by services and middleware.
// Normalized into the standard response envelope by the global error handler (docs/03 §5.2, docs/08 §1).

export interface AppErrorField {
  field: string;
  message: string;
}

export class AppError extends Error {
  readonly statusCode: number;
  readonly errors?: AppErrorField[];

  constructor(message: string, statusCode = 500, errors?: AppErrorField[]) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    if (errors) {
      this.errors = errors;
    }
  }
}
