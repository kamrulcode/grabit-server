// Centralized error handling: normalizes every error into the standard
// response envelope (docs/08 §1). Unknown errors return a generic 500 —
// never a stack trace or internal detail (docs/03 §5.2, docs/14 §12).

import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../utils/app-error.js';
import type { ApiErrorResponse, ApiFieldError } from '../utils/api-response.js';

export function notFoundHandler(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404));
}

function isDuplicateKeyError(
  error: unknown,
): error is { code: number; keyPattern?: Record<string, unknown> } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 11000
  );
}

function isJsonParseError(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    (typeof error === 'object' &&
      error !== null &&
      'type' in error &&
      (error as { type?: unknown }).type === 'entity.parse.failed')
  );
}

// body-parser rejections (too large, bad charset, …) are the client's fault
// and carry their own 4xx status.
function clientErrorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('type' in error)) {
    return null;
  }
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && status >= 400 && status < 500
    ? status
    : null;
}

export function globalErrorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(error);
    return;
  }

  let statusCode = 500;
  let message = 'Something went wrong';
  let errors: ApiFieldError[] | undefined;

  if (error instanceof AppError) {
    statusCode = error.statusCode;
    message = error.message;
    errors = error.errors;
  } else if (error instanceof ZodError) {
    statusCode = 422;
    message = 'Validation failed';
    errors = error.issues.map((issue) => ({
      field: issue.path.join('.') || 'body',
      message: issue.message,
    }));
  } else if (isDuplicateKeyError(error)) {
    statusCode = 409;
    const fields = error.keyPattern ? Object.keys(error.keyPattern) : [];
    message =
      fields.length > 0
        ? `Duplicate value for unique field(s): ${fields.join(', ')}`
        : 'Duplicate value for a unique field';
  } else if (isJsonParseError(error)) {
    statusCode = 400;
    message = 'Invalid JSON in request body';
  } else {
    const status = clientErrorStatus(error);
    if (status !== null) {
      statusCode = status;
      message = status === 413 ? 'Request body is too large' : 'Invalid request';
    }
  }

  if (statusCode >= 500) {
    console.error(error);
  }

  const body: ApiErrorResponse = { success: false, message };
  if (errors) {
    body.errors = errors;
  }

  res.status(statusCode).json(body);
}
