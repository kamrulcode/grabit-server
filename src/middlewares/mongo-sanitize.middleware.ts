// NoSQL-injection hardening (docs/03 §3, docs/14 §11): strips keys starting
// with `$` or containing `.` from the request body, params, and query so
// operator injection such as `{ "$ne": null }` cannot reach a query builder.
//
// Implemented locally rather than via express-mongo-sanitize, whose
// `req[key] = target` assignment throws under Express 5, where `req.query`
// is a getter-only property. The query is shadowed with an own property
// carrying the sanitized copy instead.

import type { NextFunction, Request, Response } from 'express';

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }

  if (typeof value === 'object' && value !== null) {
    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key.startsWith('$') || key.includes('.') || key === '__proto__') {
        continue;
      }
      sanitized[key] = sanitizeValue(entry);
    }
    return sanitized;
  }

  return value;
}

export function mongoSanitize(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  if (req.body !== undefined) {
    req.body = sanitizeValue(req.body);
  }

  if (req.params) {
    const sanitizedParams = sanitizeValue(req.params) as Record<string, string>;
    for (const key of Object.keys(req.params)) {
      delete req.params[key];
    }
    Object.assign(req.params, sanitizedParams);
  }

  Object.defineProperty(req, 'query', {
    value: sanitizeValue(req.query),
    writable: true,
    configurable: true,
    enumerable: true,
  });

  next();
}
