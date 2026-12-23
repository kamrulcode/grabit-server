// AI assistant endpoint definitions (docs/08 §13, docs/12 §9).
// Chat is public: optional auth identifies the rate-limit bucket
// (20/hour per authenticated user, 5/hour per guest IP) and runs BEFORE
// the limiter so the key can be the user id when signed in.

import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Request } from 'express';
import { authenticate, optionalAuthenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  aiHealthHandler,
  chatHandler,
} from './ai-assistant.controller.js';
import { chatBodySchema } from './ai-assistant.validation.js';

const aiRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => req.user?.id ?? req.ip ?? 'unknown',
  max: (req: Request) => (req.user ? 20 : 5),
  validate: { keyGeneratorIpFallback: false },
  handler: (_req, res) => {
    res.status(429).json({
      success: false,
      message: "You've asked a lot of questions. Try again in a few minutes.",
    });
  },
});

const router = Router();

router.post(
  '/chat',
  optionalAuthenticate,
  aiRateLimiter,
  validateRequest({ body: chatBodySchema }),
  chatHandler,
);

router.get(
  '/health',
  authenticate,
  authorize('admin'),
  aiHealthHandler,
);

export const aiAssistantRouter = router;
