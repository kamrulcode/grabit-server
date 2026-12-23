// Wishlist endpoint definitions: paths and middleware chain (docs/08 §10).
// Every route is authenticated and owner-scoped to the token user in the
// service — a guest gets 401 and there is no way to address another
// user's wishlist from the URL.

import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  addToWishlistHandler,
  checkWishlistHandler,
  getWishlistHandler,
  removeFromWishlistHandler,
} from './wishlist.controller.js';
import { wishlistListingIdParamSchema } from './wishlist.validation.js';

const router = Router();

router.get(
  '/',
  authenticate,
  authorize('user', 'seller'),
  getWishlistHandler,
);

router.post(
  '/:listingId',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ params: wishlistListingIdParamSchema }),
  addToWishlistHandler,
);

router.delete(
  '/:listingId',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ params: wishlistListingIdParamSchema }),
  removeFromWishlistHandler,
);

router.get(
  '/check/:listingId',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ params: wishlistListingIdParamSchema }),
  checkWishlistHandler,
);

export const wishlistRouter = router;
