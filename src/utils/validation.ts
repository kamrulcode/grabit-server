// Shared Zod primitives for module validation schemas.

import { z } from 'zod';

export const objectIdSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{24}$/, 'Invalid ObjectId');

export function isCloudinaryImageUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname === 'res.cloudinary.com' &&
      /^\/[^/]+\/image\/upload\/.+/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

// Seller documents: a file in a private folder, either the public delivery
// type (older uploads, pasted links) or Cloudinary's private type.
export function isCloudinaryDocumentUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname === 'res.cloudinary.com' &&
      /^\/[^/]+\/image\/(upload|private)\/.+/.test(url.pathname) &&
      url.pathname.includes('/private/')
    );
  } catch {
    return false;
  }
}

export const cloudinaryImageUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(isCloudinaryImageUrl, {
    message: 'Must be a Cloudinary image URL',
  });

// Query strings arrive as strings; accept exactly 'true'/'false'.
export const booleanQuerySchema = z.preprocess((value) => {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}, z.boolean().optional());

export const pageQuerySchema = z.coerce
  .number()
  .int('page must be an integer')
  .min(1, 'page must be at least 1')
  .default(1);

export const limitQuerySchema = (defaultLimit: number) =>
  z.coerce
    .number()
    .int('limit must be an integer')
    .min(1, 'limit must be at least 1')
    .max(100, 'limit must not exceed 100')
    .default(defaultLimit);

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
