// Seller listing promotion validation. The price is NEVER accepted from
// the client: `days` selects a server-side plan and the service prices it.

import { z } from 'zod';
import {
  limitQuerySchema,
  objectIdSchema,
  pageQuerySchema,
} from '../../utils/validation.js';

const PLAN_ALIASES: Record<string, number> = {
  '7': 7,
  '7d': 7,
  weekly: 7,
  '30': 30,
  '30d': 30,
  monthly: 30,
};

export const promotionDaysSchema = z.preprocess((value) => {
  if (typeof value === 'string') {
    return PLAN_ALIASES[value.trim().toLowerCase()] ?? value;
  }
  return value;
}, z.union([z.literal(7), z.literal(30)]));

export const createPromotionBodySchema = z.object({
  listingId: objectIdSchema.optional(),
  days: promotionDaysSchema.optional().default(30),
});

export const promotionIdParamSchema = z.object({
  id: objectIdSchema,
});

export const myPromotionsQuerySchema = z.object({
  status: z.enum(['pending', 'paid', 'failed']).optional(),
  page: pageQuerySchema,
  limit: limitQuerySchema(12),
});

export type CreatePromotionInput = z.infer<typeof createPromotionBodySchema>;
export type PromotionDays = z.infer<typeof promotionDaysSchema>;
export type MyPromotionsQuery = z.infer<typeof myPromotionsQuerySchema>;
