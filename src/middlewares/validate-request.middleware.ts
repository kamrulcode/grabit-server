// Zod validation of body/query/params (docs/03 §3, docs/09 §10).
// On success the parsed values replace the raw ones, so unknown body fields
// (status, sellerId, isFeatured, …) are stripped by the schema allowlist and
// never reach a service. Failures throw ZodError → 422 envelope.

import type { NextFunction, Request, Response } from 'express';
import type { ZodType } from 'zod';

export interface RequestSchemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

export function validateRequest(
  schemas: RequestSchemas,
): (req: Request, _res: Response, next: NextFunction) => void {
  return (req, _res, next) => {
    try {
      if (schemas.body) {
        req.body = schemas.body.parse(req.body ?? {});
      }

      if (schemas.query) {
        const parsedQuery = schemas.query.parse(req.query);
        // Express 5 exposes req.query as a getter-only property.
        Object.defineProperty(req, 'query', {
          value: parsedQuery,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      }

      if (schemas.params) {
        const parsedParams = schemas.params.parse(req.params) as Record<
          string,
          string
        >;
        for (const key of Object.keys(req.params)) {
          delete req.params[key];
        }
        Object.assign(req.params, parsedParams);
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}
