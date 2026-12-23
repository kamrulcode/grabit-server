// Order endpoint definitions: paths and middleware chain (docs/08 §7).
// Static segments (my/seller) are registered before /:id so Express does
// not capture them as order ids. Buyer/seller identity always comes from
// the token; the service re-checks party ownership per order.

import { Router } from 'express';
import { requireApprovedSeller } from '../../middlewares/approved-seller.middleware.js';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  cancelOrderHandler,
  createOrderHandler,
  deliverOrderHandler,
  getAdminOrdersHandler,
  getMyOrdersHandler,
  getOrderHandler,
  getSellerOrdersHandler,
  refundOrderHandler,
  shipOrderHandler,
} from './order.controller.js';
import {
  adminOrdersQuerySchema,
  cancelOrderBodySchema,
  createOrderBodySchema,
  myOrdersQuerySchema,
  orderIdParamSchema,
  refundOrderBodySchema,
  sellerOrdersQuerySchema,
  shipOrderBodySchema,
} from './order.validation.js';

const router = Router();

// Create a pending order at checkout (amount derived from the listing).
router.post(
  '/',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ body: createOrderBodySchema }),
  createOrderHandler,
);

// Buyer's own orders (token-scoped).
router.get(
  '/my',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ query: myOrdersQuerySchema }),
  getMyOrdersHandler,
);

// Orders received by the signed-in seller.
router.get(
  '/seller',
  authenticate,
  authorize('seller'),
  requireApprovedSeller,
  validateRequest({ query: sellerOrdersQuerySchema }),
  getSellerOrdersHandler,
);

// Platform-wide orders (admin).
router.get(
  '/',
  authenticate,
  authorize('admin'),
  validateRequest({ query: adminOrdersQuerySchema }),
  getAdminOrdersHandler,
);

// One order: buyer, seller, or admin (enforced in the service).
router.get(
  '/:id',
  authenticate,
  validateRequest({ params: orderIdParamSchema }),
  getOrderHandler,
);

// Seller marks the order shipped (paid + confirmed only, in the service).
router.patch(
  '/:id/ship',
  authenticate,
  authorize('seller'),
  requireApprovedSeller,
  validateRequest({
    params: orderIdParamSchema,
    body: shipOrderBodySchema,
  }),
  shipOrderHandler,
);

// Buyer or seller confirms delivery.
router.patch(
  '/:id/deliver',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ params: orderIdParamSchema }),
  deliverOrderHandler,
);

// Buyer cancels while unpaid; admin cancels unpaired orders. Sellers are
// let through so the service can return its specific 403 (docs/08 §7.7).
router.patch(
  '/:id/cancel',
  authenticate,
  authorize('user', 'seller', 'admin'),
  validateRequest({ params: orderIdParamSchema, body: cancelOrderBodySchema }),
  cancelOrderHandler,
);

// Admin-only refund (reason required).
router.patch(
  '/:id/refund',
  authenticate,
  authorize('admin'),
  validateRequest({
    params: orderIdParamSchema,
    body: refundOrderBodySchema,
  }),
  refundOrderHandler,
);

export const orderRouter = router;
