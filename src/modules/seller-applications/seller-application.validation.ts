// Seller approval workflow validation (docs/08 §4.1).
// Only application creation is implemented so far (registration flow);
// the admin review queue and approve/reject actions land with the
// seller-applications module phase.

import { z } from 'zod';
import { isCloudinaryDocumentUrl } from '../../utils/validation.js';

export const createSellerApplicationBodySchema = z.object({
  businessName: z
    .string()
    .trim()
    .min(2, 'Business name must be at least 2 characters')
    .max(80, 'Business name must be at most 80 characters'),
  businessDescription: z
    .string()
    .trim()
    .min(20, 'Business description must be at least 20 characters')
    .max(500, 'Business description must be at most 500 characters'),
  nidOrDocument: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine(isCloudinaryDocumentUrl, {
      message: 'Document must be a Cloudinary URL in the private folder',
    }),
  // The applicant's own name for the file; the URL does not carry it.
  documentFileName: z.string().trim().min(1).max(255).optional(),
});

export const rejectSellerApplicationBodySchema = z.object({
  reason: z
    .string()
    .trim()
    .min(10, 'Rejection reason must be at least 10 characters')
    .max(300, 'Rejection reason must be at most 300 characters'),
});

export const listSellerApplicationsQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected']).default('pending'),
  search: z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }, z.string().max(100).optional()),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

export const sellerApplicationIdParamSchema = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid ObjectId'),
});

export type CreateSellerApplicationInput = z.infer<
  typeof createSellerApplicationBodySchema
>;
export type RejectSellerApplicationInput = z.infer<
  typeof rejectSellerApplicationBodySchema
>;
export type ListSellerApplicationsQuery = z.infer<
  typeof listSellerApplicationsQuerySchema
>;
