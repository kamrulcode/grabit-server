// Orders validation (docs/08 §7). The request body carries NO amount and NO
// buyerId: both are stripped by the schema allowlist and derived server-side
// from the listing and the token instead.

import { z } from 'zod';
import {
  booleanQuerySchema,
  limitQuerySchema,
  objectIdSchema,
  pageQuerySchema,
} from '../../utils/validation.js';

export const ORDER_STATUS_VALUES = [
  'pending',
  'confirmed',
  'shipped',
  'delivered',
  'cancelled',
  'refunded',
] as const;

// Order-level payment status is deliberately separate from order status
// (docs/07 §3.4, docs/11 §6): pending/failed orders stay retryable, paid
// orders move forward, refunded is terminal.
export const ORDER_PAYMENT_STATUS_VALUES = [
  'unpaid',
  'paid',
  'failed',
  'refunded',
] as const;

export type OrderStatus = (typeof ORDER_STATUS_VALUES)[number];
export type OrderPaymentStatus =
  (typeof ORDER_PAYMENT_STATUS_VALUES)[number];

const bdPhoneSchema = z
  .string()
  .trim()
  .transform((value) => value.replace(/[\s.-]/g, ''))
  .refine((value) => /^(\+880|880|0)?1[3-9]\d{8}$/.test(value), {
    message: 'Phone must be a valid Bangladeshi mobile number',
  });

export const shippingAddressSchema = z.object({
  fullName: z.string().trim().min(2).max(60),
  phone: bdPhoneSchema,
  addressLine: z.string().trim().min(5).max(200),
  city: z.string().trim().min(2).max(50),
  postcode: z.string().trim().min(4).max(10),
  note: z.string().trim().max(200).optional(),
});

export const createOrderBodySchema = z.object({
  listingId: objectIdSchema,
  shippingAddress: shippingAddressSchema,
});

export const shipOrderBodySchema = z.object({
  trackingNote: z.string().trim().min(1).max(300).optional(),
});

export const cancelOrderBodySchema = z.object({
  reason: z.string().trim().min(3).max(300).optional(),
});

export const refundOrderBodySchema = z.object({
  reason: z
    .string()
    .trim()
    .min(10, 'Refund reason must be at least 10 characters')
    .max(300, 'Refund reason must be at most 300 characters'),
});

export const orderIdParamSchema = z.object({
  id: objectIdSchema,
});

const optionalTrimmedString = (max: number) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }, z.string().max(max).optional());

export const orderSortSchema = z.enum(['newest', 'oldest']).default('newest');

const orderListFields = {
  status: z.enum(ORDER_STATUS_VALUES).optional(),
  paymentStatus: z.enum(ORDER_PAYMENT_STATUS_VALUES).optional(),
  search: optionalTrimmedString(100),
  sort: orderSortSchema,
  page: pageQuerySchema,
  limit: limitQuerySchema(12),
};

export const myOrdersQuerySchema = z.object({
  ...orderListFields,
  hasReview: booleanQuerySchema,
});

export const sellerOrdersQuerySchema = z.object(orderListFields);

// Accepts ISO datetimes and plain dates (YYYY-MM-DD); invalid values are 422.
export const dateQuerySchema = z.preprocess((value) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') return value;
  return new Date(value);
}, z.date().optional());

export const adminOrdersQuerySchema = z.object({
  ...orderListFields,
  buyerId: objectIdSchema.optional(),
  sellerId: objectIdSchema.optional(),
  dateFrom: dateQuerySchema,
  dateTo: dateQuerySchema,
});

export type CreateOrderInput = z.infer<typeof createOrderBodySchema>;
export type ShippingAddressInput = z.infer<typeof shippingAddressSchema>;
export type ShipOrderInput = z.infer<typeof shipOrderBodySchema>;
export type CancelOrderInput = z.infer<typeof cancelOrderBodySchema>;
export type RefundOrderInput = z.infer<typeof refundOrderBodySchema>;
export type MyOrdersQuery = z.infer<typeof myOrdersQuerySchema>;
export type SellerOrdersQuery = z.infer<typeof sellerOrdersQuerySchema>;
export type AdminOrdersQuery = z.infer<typeof adminOrdersQuerySchema>;
