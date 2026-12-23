// Wishlist validation (docs/08 §10). The wishlist owner always comes from
// the token — there is intentionally no userId parameter anywhere here.

import { z } from 'zod';
import { objectIdSchema } from '../../utils/validation.js';

export const wishlistListingIdParamSchema = z.object({
  listingId: objectIdSchema,
});

export const wishlistCheckParamSchema = z.object({
  listingId: objectIdSchema,
});

export type WishlistListingIdParam = z.infer<
  typeof wishlistListingIdParamSchema
>;
