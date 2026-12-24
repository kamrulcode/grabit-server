// AI assistant HTTP handlers. The chat endpoint is public (optional auth
// only decides which rate-limit bucket applies); the health check is
// admin-only. Gemini failures degrade gracefully: retrieval results are
// still returned, with the failure's status (429/502/503/504) and a generic
// sentence — provider detail never leaks.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import { AppError } from '../../utils/app-error.js';
import {
  AiUnavailableError,
  chat,
  checkAiHealth,
} from './ai-assistant.service.js';
import type { ChatInput } from './ai-assistant.validation.js';

export const chatHandler = catchAsync(async (req, res) => {
  try {
    const data = await chat(req.body as ChatInput);
    sendResponse(res, 200, 'Assistant responded', data);
  } catch (error) {
    if (error instanceof AiUnavailableError) {
      if (error.retryAfterSeconds) {
        res.set('Retry-After', String(error.retryAfterSeconds));
      }
      res.status(error.status).json({
        success: false,
        message: error.message,
        data: {
          reply: error.fallbackReply,
          suggestedListings: error.suggestedListings,
          suggestedCategories: error.suggestedCategories,
        },
      });
      return;
    }
    throw error;
  }
});

export const aiHealthHandler = catchAsync(async (_req, res) => {
  const ok = await checkAiHealth();
  if (!ok) {
    throw new AppError('The assistant is unavailable right now.', 503);
  }
  sendResponse(res, 200, 'AI assistant is available', { status: 'ok' });
});
