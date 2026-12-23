// Analytics endpoint definitions: paths and middleware chain (docs/08 §12).
// Buyer/seller scopes come from the token in the service — these routes
// accept no scope parameters at all.

import { Router } from 'express';
import { requireApprovedSeller } from '../../middlewares/approved-seller.middleware.js';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  getAdminAnalyticsHandler,
  getAdminRevenueHandler,
  getAdminTrendsHandler,
  getBuyerAnalyticsHandler,
  getPopularCategoriesHandler,
  getPublicAnalyticsHandler,
  getSellerAnalyticsHandler,
  getSellerApplicationStatsHandler,
} from './analytics.controller.js';
import { trendsQuerySchema } from './analytics.validation.js';

const router = Router();

router.get(
  '/buyer',
  authenticate,
  authorize('user', 'seller'),
  getBuyerAnalyticsHandler,
);

router.get(
  '/seller',
  authenticate,
  authorize('seller'),
  requireApprovedSeller,
  getSellerAnalyticsHandler,
);

router.get(
  '/admin',
  authenticate,
  authorize('admin'),
  getAdminAnalyticsHandler,
);

router.get(
  '/admin/trends',
  authenticate,
  authorize('admin'),
  validateRequest({ query: trendsQuerySchema }),
  getAdminTrendsHandler,
);

router.get(
  '/admin/categories',
  authenticate,
  authorize('admin'),
  getPopularCategoriesHandler,
);

router.get(
  '/admin/revenue',
  authenticate,
  authorize('admin'),
  getAdminRevenueHandler,
);

router.get(
  '/admin/seller-applications',
  authenticate,
  authorize('admin'),
  getSellerApplicationStatsHandler,
);

// Public trust counters (aggregates only — never revenue).
router.get('/public', getPublicAnalyticsHandler);

export const analyticsRouter = router;
