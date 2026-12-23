// Review endpoint definitions: paths and middleware chain (docs/08 §9).
// /my and /testimonials are registered before /:id so Express never
// captures them as review ids. Party checks (buyer/author/admin) are
// enforced in the service, on top of these role gates.

import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  createReviewHandler,
  deleteReviewHandler,
  getAdminReviewsHandler,
  getMyReviewsHandler,
  getSellerReviewsHandler,
  getTestimonialsHandler,
  updateReviewHandler,
} from './review.controller.js';
import {
  adminReviewsQuerySchema,
  createReviewBodySchema,
  myReviewsQuerySchema,
  reviewIdParamSchema,
  sellerIdParamSchema,
  sellerReviewsQuerySchema,
  testimonialsQuerySchema,
  updateReviewBodySchema,
} from './review.validation.js';

const router = Router();

// Create a review (delivered orders, buyer only — enforced in service).
router.post(
  '/',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ body: createReviewBodySchema }),
  createReviewHandler,
);

router.get(
  '/my',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ query: myReviewsQuerySchema }),
  getMyReviewsHandler,
);

// Home page testimonials: empty array rather than an error when none qualify.
router.get(
  '/testimonials',
  validateRequest({ query: testimonialsQuerySchema }),
  getTestimonialsHandler,
);

// A seller's public reviews + aggregate summary.
router.get(
  '/seller/:sellerId',
  validateRequest({
    params: sellerIdParamSchema,
    query: sellerReviewsQuerySchema,
  }),
  getSellerReviewsHandler,
);

// Platform-wide review moderation (admin).
router.get(
  '/',
  authenticate,
  authorize('admin'),
  validateRequest({ query: adminReviewsQuerySchema }),
  getAdminReviewsHandler,
);

// Edit own review within 24 hours (enforced in service).
router.patch(
  '/:id',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ params: reviewIdParamSchema, body: updateReviewBodySchema }),
  updateReviewHandler,
);

// Delete own review, or admin removal.
router.delete(
  '/:id',
  authenticate,
  authorize('user', 'seller', 'admin'),
  validateRequest({ params: reviewIdParamSchema }),
  deleteReviewHandler,
);

export const reviewRouter = router;
