// Promotion endpoint definitions. Creation is seller-only (approved
// sellers); reads are owner-or-admin in the service.

import { Router } from 'express';
import { requireApprovedSeller } from '../../middlewares/approved-seller.middleware.js';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  createPromotionHandler,
  getMyPromotionsHandler,
  getPromotionHandler,
} from './promotion.controller.js';
import {
  createPromotionBodySchema,
  myPromotionsQuerySchema,
  promotionIdParamSchema,
} from './promotion.validation.js';

const router = Router();

router.post(
  '/',
  authenticate,
  authorize('seller'),
  requireApprovedSeller,
  validateRequest({ body: createPromotionBodySchema }),
  createPromotionHandler,
);

router.get(
  '/my',
  authenticate,
  authorize('seller'),
  requireApprovedSeller,
  validateRequest({ query: myPromotionsQuerySchema }),
  getMyPromotionsHandler,
);

router.get(
  '/:id',
  authenticate,
  validateRequest({ params: promotionIdParamSchema }),
  getPromotionHandler,
);

export const promotionRouter = router;
