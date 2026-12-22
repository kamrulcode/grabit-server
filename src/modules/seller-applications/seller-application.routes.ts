// Seller-application endpoint definitions: paths and middleware chain
// (docs/08 §4). /me is registered before /:id.

import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  approveSellerApplicationHandler,
  createSellerApplicationHandler,
  getMySellerApplicationHandler,
  getSellerApplicationHandler,
  listSellerApplicationsHandler,
  rejectSellerApplicationHandler,
} from './seller-application.controller.js';
import {
  createSellerApplicationBodySchema,
  listSellerApplicationsQuerySchema,
  rejectSellerApplicationBodySchema,
  sellerApplicationIdParamSchema,
} from './seller-application.validation.js';

const router = Router();

router.post(
  '/',
  authenticate,
  // Buyers upgrading (Path B) and just-registered pending sellers completing
  // Path A both submit here; the service rejects approved sellers/admins.
  authorize('user', 'seller'),
  validateRequest({ body: createSellerApplicationBodySchema }),
  createSellerApplicationHandler,
);

router.get(
  '/me',
  authenticate,
  authorize('user', 'seller'),
  getMySellerApplicationHandler,
);

router.get(
  '/',
  authenticate,
  authorize('admin'),
  validateRequest({ query: listSellerApplicationsQuerySchema }),
  listSellerApplicationsHandler,
);

router.get(
  '/:id',
  authenticate,
  authorize('admin'),
  validateRequest({ params: sellerApplicationIdParamSchema }),
  getSellerApplicationHandler,
);

router.patch(
  '/:id/approve',
  authenticate,
  authorize('admin'),
  validateRequest({ params: sellerApplicationIdParamSchema }),
  approveSellerApplicationHandler,
);

router.patch(
  '/:id/reject',
  authenticate,
  authorize('admin'),
  validateRequest({
    params: sellerApplicationIdParamSchema,
    body: rejectSellerApplicationBodySchema,
  }),
  rejectSellerApplicationHandler,
);

export const sellerApplicationRouter = router;
