// Seller approval workflow validation (docs/08 §4.1).
// Only application creation is implemented so far (registration flow);
// the admin review queue and approve/reject actions land with the
// seller-applications module phase.

import { z } from 'zod';
import { isCloudinaryImageUrl } from '../../utils/validation.js';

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
    .refine(
      (value) =>
        isCloudinaryImageUrl(value) &&
        new URL(value).pathname.includes('/private/'),
      {
        message:
          'Document must be a Cloudinary URL in the private folder',
      },
    ),
});

export type CreateSellerApplicationInput = z.infer<
  typeof createSellerApplicationBodySchema
>;
