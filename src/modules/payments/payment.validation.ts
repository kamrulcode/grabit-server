// Payments validation (docs/08 §8). Gateway callbacks are deliberately NOT
// schema-validated here: their fields arrive form-encoded from SSLCommerz
// and are extracted defensively in the service — a Zod 422 on a gateway
// callback would only retry-loop, and authenticity comes from signature
// validation plus the gateway's own validation API, never from shape checks.

import { z } from 'zod';
import {
  limitQuerySchema,
  objectIdSchema,
  pageQuerySchema,
} from '../../utils/validation.js';

export const PAYMENT_METHODS = ['sslcommerz'] as const;

export const PAYMENT_RECORD_STATUS_VALUES = [
  'pending',
  'paid',
  'failed',
  'refunded',
] as const;

export const PAYMENT_TYPE_VALUES = ['payment', 'refund', 'promotion'] as const;

export const initPaymentBodySchema = z.object({
  orderId: objectIdSchema,
});

export const receiptOrderIdParamSchema = z.object({
  orderId: objectIdSchema,
});

const optionalTrimmedString = (max: number) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }, z.string().max(max).optional());

export const dateQuerySchema = z.preprocess((value) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') return value;
  return new Date(value);
}, z.date().optional());

export const listPaymentsQuerySchema = z.object({
  status: z.enum(PAYMENT_RECORD_STATUS_VALUES).optional(),
  type: z.enum(PAYMENT_TYPE_VALUES).optional(),
  method: optionalTrimmedString(50),
  search: optionalTrimmedString(100),
  dateFrom: dateQuerySchema,
  dateTo: dateQuerySchema,
  page: pageQuerySchema,
  limit: limitQuerySchema(10),
});

export type InitPaymentInput = z.infer<typeof initPaymentBodySchema>;
export type ListPaymentsQuery = z.infer<typeof listPaymentsQuerySchema>;
