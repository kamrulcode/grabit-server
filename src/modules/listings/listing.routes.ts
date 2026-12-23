// Listing endpoint definitions: paths and middleware chain (docs/08 §6).
// Static segments (locations/my/admin) are registered before /:id so Express
// does not capture them as listing ids.

import { Router } from 'express';
import { requireApprovedSellerOrAdmin, requireApprovedSeller } from '../../middlewares/approved-seller.middleware.js';
import { authenticate, optionalAuthenticate } from '../../middlewares/auth.middleware.js';
import { requireListingOwner, requireListingOwnerOrAdmin } from '../../middlewares/ownership.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  adminListListingsHandler,
  approveListingHandler,
  browseListingsHandler,
  createListingHandler,
  deleteListingHandler,
  featureListingHandler,
  getListingHandler,
  getListingLocationsHandler,
  getMyListingCountsHandler,
  getMyListingsHandler,
  rejectListingHandler,
  updateListingHandler,
} from './listing.controller.js';
import {
  adminListingsQuerySchema,
  browseListingsQuerySchema,
  createListingBodySchema,
  featureListingBodySchema,
  listingIdParamSchema,
  myListingsQuerySchema,
  rejectListingBodySchema,
  updateListingBodySchema,
} from './listing.validation.js';
import { createPromotionHandler } from '../promotions/promotion.controller.js';
import { createPromotionBodySchema } from '../promotions/promotion.validation.js';

const router = Router();

// Public catalogue
router.get(
  '/',
  validateRequest({ query: browseListingsQuerySchema }),
  browseListingsHandler,
);
router.get('/locations', getListingLocationsHandler);

// Seller's own listings (token-scoped; no sellerId is read from the query)
router.get(
  '/my',
  authenticate,
  authorize('seller'),
  requireApprovedSeller,
  validateRequest({ query: myListingsQuerySchema }),
  getMyListingsHandler,
);
router.get(
  '/my/counts',
  authenticate,
  authorize('seller'),
  requireApprovedSeller,
  getMyListingCountsHandler,
);

// Admin moderation queue
router.get(
  '/admin/all',
  authenticate,
  authorize('admin'),
  validateRequest({ query: adminListingsQuerySchema }),
  adminListListingsHandler,
);

// Single listing: public, with the owner/admin preview carve-out in the service
router.get('/:id', optionalAuthenticate, getListingHandler);

router.post(
  '/',
  authenticate,
  authorize('seller'),
  requireApprovedSeller,
  validateRequest({ body: createListingBodySchema }),
  createListingHandler,
);

router.patch(
  '/:id',
  authenticate,
  authorize('seller'),
  requireApprovedSeller,
  validateRequest({ params: listingIdParamSchema, body: updateListingBodySchema }),
  requireListingOwner,
  updateListingHandler,
);

router.delete(
  '/:id',
  authenticate,
  authorize('seller', 'admin'),
  requireApprovedSellerOrAdmin,
  validateRequest({ params: listingIdParamSchema }),
  requireListingOwnerOrAdmin,
  deleteListingHandler,
);

router.patch(
  '/:id/approve',
  authenticate,
  authorize('admin'),
  validateRequest({ params: listingIdParamSchema }),
  approveListingHandler,
);

router.patch(
  '/:id/reject',
  authenticate,
  authorize('admin'),
  validateRequest({ params: listingIdParamSchema, body: rejectListingBodySchema }),
  rejectListingHandler,
);

// Paid seller promotion (alias of POST /promotions with the listing id
// in the path). Placement and payment verification live in the
// promotions/payments modules.
router.post(
  '/:id/promote',
  authenticate,
  authorize('seller'),
  requireApprovedSeller,
  validateRequest({
    params: listingIdParamSchema,
    body: createPromotionBodySchema,
  }),
  createPromotionHandler,
);

router.patch(
  '/:id/feature',
  authenticate,
  authorize('admin'),
  validateRequest({ params: listingIdParamSchema, body: featureListingBodySchema }),
  featureListingHandler,
);

export const listingRouter = router;
