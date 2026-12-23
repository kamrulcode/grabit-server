// Hourly per-account limits for the expensive routes (docs/08 §1). Mount after
// `authenticate`. Counters live in memory, so each server instance counts
// its own.

import { rateLimit } from 'express-rate-limit';
import type { Request } from 'express';

export function userRateLimit(limit: number, message: string) {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: Request) => req.user?.id ?? req.ip ?? 'unknown',
    validate: { keyGeneratorIpFallback: false },
    handler: (_req, res) => {
      res.status(429).json({ success: false, message });
    },
  });
}
