// Seller-application endpoint definitions: paths and middleware chain.
// Application creation only for now (docs/08 §4.1); the review queue and
// approve/reject actions land with the seller-applications phase.

import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import { createSellerApplicationHandler } from './seller-application.controller.js';
import { createSellerApplicationBodySchema } from './seller-application.validation.js';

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

export const sellerApplicationRouter = router;
