// Reviews validation (docs/08 §9). `rating` is an integer 1–5 and
// `comment` is 10–500 chars. reviewerId/sellerId/listingId are never
// accepted from the client — the allowlist strips them and the service
// derives all three from the order document.

import { z } from 'zod';
import {
  limitQuerySchema,
  objectIdSchema,
  pageQuerySchema,
} from '../../utils/validation.js';

export const createReviewBodySchema = z.object({
  orderId: objectIdSchema,
  rating: z.number().int('Rating must be a whole number').min(1).max(5),
  comment: z.string().trim().min(10).max(500),
});

export const updateReviewBodySchema = z
  .object({
    rating: z.number().int('Rating must be a whole number').min(1).max(5).optional(),
    comment: z.string().trim().min(10).max(500).optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'At least one field must be provided',
  });

export const reviewIdParamSchema = z.object({
  id: objectIdSchema,
});

export const sellerIdParamSchema = z.object({
  sellerId: objectIdSchema,
});

const ratingQuerySchema = z.coerce
  .number()
  .int('rating must be an integer')
  .min(1)
  .max(5)
  .optional();

const optionalTrimmedString = (max: number) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }, z.string().max(max).optional());

export const myReviewsQuerySchema = z.object({
  page: pageQuerySchema,
  limit: limitQuerySchema(12),
});

export const sellerReviewsQuerySchema = z.object({
  rating: ratingQuerySchema,
  page: pageQuerySchema,
  limit: limitQuerySchema(12),
});

export const testimonialsQuerySchema = z.object({
  limit: limitQuerySchema(3),
});

export const adminReviewsQuerySchema = z.object({
  rating: ratingQuerySchema,
  sellerId: objectIdSchema.optional(),
  search: optionalTrimmedString(100),
  page: pageQuerySchema,
  limit: limitQuerySchema(12),
});

export type CreateReviewInput = z.infer<typeof createReviewBodySchema>;
export type UpdateReviewInput = z.infer<typeof updateReviewBodySchema>;
export type MyReviewsQuery = z.infer<typeof myReviewsQuerySchema>;
export type SellerReviewsQuery = z.infer<typeof sellerReviewsQuerySchema>;
export type TestimonialsQuery = z.infer<typeof testimonialsQuerySchema>;
export type AdminReviewsQuery = z.infer<typeof adminReviewsQuerySchema>;
