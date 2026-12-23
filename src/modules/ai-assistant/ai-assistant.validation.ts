// AI assistant validation (docs/08 §13.1): message 1–500 chars, history
// capped at 10 turns of ≤500 chars. Anything beyond that is a 422, and
// the rate limiter (in the routes) bounds volume per user/IP.

import { z } from 'zod';

export const chatMessageSchema = z.object({
  role: z.enum(['user', 'assistant', 'model']),
  content: z.string().trim().min(1).max(500),
});

export const chatBodySchema = z.object({
  message: z.string().trim().min(1).max(500),
  history: z.array(chatMessageSchema).max(10).optional().default([]),
});

export type ChatInput = z.infer<typeof chatBodySchema>;
export type ChatTurn = z.infer<typeof chatMessageSchema>;
