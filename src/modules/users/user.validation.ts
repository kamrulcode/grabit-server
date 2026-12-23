// User profile and admin-management validation (docs/08 §3).
// Privilege fields (role, sellerStatus, isBanned, email, …) are not in any
// schema, so the allowlist strips them even if a client sends them.

import { z } from 'zod';
import { env } from '../../config/env.js';
import {
  booleanQuerySchema,
  cloudinaryImageUrlSchema,
  limitQuerySchema,
  objectIdSchema,
  pageQuerySchema,
} from '../../utils/validation.js';

export const SELLER_STATUS_VALUES = [
  'pending',
  'approved',
  'rejected',
  'suspended',
] as const;

const optionalTrimmedString = (max: number) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }, z.string().max(max).optional());

export const updateMyProfileBodySchema = z
  .object({
    name: z.string().trim().min(2).max(60).optional(),
    phone: z.preprocess(
      (value) => {
        if (typeof value !== 'string') return value;
        const trimmed = value.trim();
        return trimmed === '' ? undefined : trimmed;
      },
      z
        .string()
        .regex(/^(\+880|0)1[3-9]\d{8}$/, 'Enter a valid Bangladeshi phone number')
        .optional(),
    ),
    address: z.string().trim().max(200).optional(),
    profileImage: cloudinaryImageUrlSchema
      .refine(
        (value) =>
          !env.CLOUDINARY_CLOUD_NAME ||
          (URL.canParse(value) &&
            new URL(value).pathname.startsWith(`/${env.CLOUDINARY_CLOUD_NAME}/`)),
        { message: 'Image must come from this site’s uploads' },
      )
      .optional(),
    businessName: z.string().trim().min(2).max(80).optional(),
    businessDescription: z.string().trim().min(20).max(500).optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'At least one field must be provided',
  });

export const listUsersQuerySchema = z.object({
  search: optionalTrimmedString(100),
  role: z.enum(['admin', 'user', 'seller']).optional(),
  sellerStatus: z.enum(SELLER_STATUS_VALUES).optional(),
  isBanned: booleanQuerySchema,
  sort: z.enum(['createdAt', '-createdAt', 'name', '-name']).default('-createdAt'),
  page: pageQuerySchema,
  limit: limitQuerySchema(10),
});

export const userIdParamSchema = z.object({
  id: objectIdSchema,
});

export const promoteToSellerBodySchema = z.object({
  businessName: z.string().trim().min(2).max(80).optional(),
  businessDescription: z.string().trim().min(20).max(500).optional(),
});

export type UpdateMyProfileInput = z.infer<typeof updateMyProfileBodySchema>;
export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
export type PromoteToSellerInput = z.infer<typeof promoteToSellerBodySchema>;
