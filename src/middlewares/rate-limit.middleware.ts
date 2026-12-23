// Hourly per-account limits for the expensive routes (docs/08 §1). Mount after
// `authenticate`. Counters live in memory, so each server instance counts
// its own.

import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { Request } from 'express';

export function userRateLimit(limit: number, message: string) {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    // ipKeyGenerator groups an IPv6 subnet into one bucket, so rotating
    // addresses cannot reset the limit.
    keyGenerator: (req: Request) =>
      req.user?.id ?? ipKeyGenerator(req.ip ?? 'unknown'),
    handler: (_req, res) => {
      res.status(429).json({ success: false, message });
    },
  });
}
