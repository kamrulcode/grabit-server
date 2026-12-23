// Marketplace catalogue validation (docs/08 §6). `price` arrives in BDT and
// is converted to integer poisha in the service (docs/02 AD-05).

import { z } from 'zod';
import {
  booleanQuerySchema,
  cloudinaryImageUrlSchema,
  limitQuerySchema,
  objectIdSchema,
  pageQuerySchema,
} from '../../utils/validation.js';

export const CONDITION_VALUES = ['new', 'like-new', 'used', 'refurbished'] as const;
export const LISTING_STATUS_VALUES = [
  'pending',
  'approved',
  'rejected',
  'sold',
  'active',
] as const;
export const LISTING_SORT_VALUES = [
  'price-asc',
  'price-desc',
  'newest',
  'popular',
] as const;

const optionalTrimmedString = (max: number) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }, z.string().max(max).optional());

const listingFields = {
  title: z.string().trim().min(5, 'Title must be at least 5 characters').max(120),
  description: z
    .string()
    .trim()
    .min(20, 'Description must be at least 20 characters')
    .max(2000),
  images: z
    .array(cloudinaryImageUrlSchema)
    .min(1, 'At least one image is required')
    .max(8, 'At most 8 images are allowed'),
  price: z
    .number({ message: 'Price must be a number' })
    .int('Price must be a whole number of taka')
    .positive('Price must be greater than 0')
    .max(10_000_000, 'Price must not exceed 10,000,000 BDT'),
  categoryId: objectIdSchema,
  condition: z.enum(CONDITION_VALUES),
  location: z.string().trim().min(2).max(100),
};

// Unknown keys (status, sellerId, isFeatured, views, …) are stripped by the
// schema allowlist; the service additionally forces status/isFeatured.
export const createListingBodySchema = z.object(listingFields);

export const updateListingBodySchema = z
  .object({
    title: listingFields.title.optional(),
    description: listingFields.description.optional(),
    images: listingFields.images.optional(),
    price: listingFields.price.optional(),
    categoryId: listingFields.categoryId.optional(),
    condition: listingFields.condition.optional(),
    location: listingFields.location.optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'At least one field must be provided',
  });

export const rejectListingBodySchema = z.object({
  reason: z
    .string()
    .trim()
    .min(10, 'Rejection reason must be at least 10 characters')
    .max(300, 'Rejection reason must be at most 300 characters'),
});

export const featureListingBodySchema = z.object({
  isFeatured: z.boolean({ message: 'isFeatured must be a boolean' }),
});

export const listingIdParamSchema = z.object({
  id: objectIdSchema,
});

// `condition` is repeatable (?condition=used&condition=like-new); a single
// comma-joined value (?condition=used,like-new) is accepted too. Empty
// values (an unset URL filter) mean "no condition filter".
const conditionQuerySchema = z.preprocess((value) => {
  if (value === undefined) return undefined;
  const values = (Array.isArray(value) ? value : [value])
    .flatMap((entry) =>
      typeof entry === 'string' ? entry.split(',') : [entry],
    )
    .map((entry) => (typeof entry === 'string' ? entry.trim() : entry))
    .filter((entry) => entry !== '');
  return values.length > 0 ? values : undefined;
}, z.array(z.enum(CONDITION_VALUES)).optional());

// An empty price bound (an unset URL filter) is no bound at all — coercing
// it to 0 would silently cap results at price <= 0 for maxPrice.
const priceBoundQuerySchema = z.preprocess(
  (value) =>
    value === undefined ||
    (typeof value === 'string' && value.trim() === '')
      ? undefined
      : value,
  z.coerce.number().int().min(0).max(10_000_000).optional(),
);

export const browseListingsQuerySchema = z
  .object({
    search: optionalTrimmedString(100),
    category: objectIdSchema.optional(),
    sellerId: objectIdSchema.optional(),
    exclude: objectIdSchema.optional(),
    minPrice: priceBoundQuerySchema,
    maxPrice: priceBoundQuerySchema,
    condition: conditionQuerySchema,
    location: optionalTrimmedString(100),
    isFeatured: booleanQuerySchema,
    sort: z.enum(LISTING_SORT_VALUES).default('newest'),
    page: pageQuerySchema,
    limit: limitQuerySchema(12),
  })
  .superRefine((value, ctx) => {
    if (
      value.minPrice !== undefined &&
      value.maxPrice !== undefined &&
      value.minPrice > value.maxPrice
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['minPrice'],
        message: 'minPrice must not exceed maxPrice',
      });
    }
  });

export const myListingsQuerySchema = z.object({
  status: z.enum(LISTING_STATUS_VALUES).optional(),
  search: optionalTrimmedString(100),
  sort: z.enum(LISTING_SORT_VALUES).default('newest'),
  page: pageQuerySchema,
  limit: limitQuerySchema(12),
  includeDeleted: booleanQuerySchema,
});

export const adminListingsQuerySchema = z.object({
  status: z.enum([...LISTING_STATUS_VALUES, 'all']).optional(),
  category: objectIdSchema.optional(),
  sellerId: objectIdSchema.optional(),
  search: optionalTrimmedString(100),
  sort: z.enum(LISTING_SORT_VALUES).optional(),
  page: pageQuerySchema,
  limit: limitQuerySchema(12),
  includeDeleted: booleanQuerySchema,
});

export type CreateListingInput = z.infer<typeof createListingBodySchema>;
export type UpdateListingInput = z.infer<typeof updateListingBodySchema>;
export type RejectListingInput = z.infer<typeof rejectListingBodySchema>;
export type FeatureListingInput = z.infer<typeof featureListingBodySchema>;
export type BrowseListingsQuery = z.infer<typeof browseListingsQuerySchema>;
export type MyListingsQuery = z.infer<typeof myListingsQuerySchema>;
export type AdminListingsQuery = z.infer<typeof adminListingsQuerySchema>;
