// Payment endpoint definitions: paths and middleware chain (docs/08 §8).
// Callbacks are intentionally unauthenticated — the gateway cannot carry a
// JWT; authenticity is signature + validation-API in the service layer.
// They are also exempt from CORS in app.ts (server-to-server/browser
// redirects from the gateway's domain).

import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  getReceiptHandler,
  initPaymentHandler,
  listPaymentsHandler,
  paymentCancelHandler,
  paymentFailHandler,
  paymentIpnHandler,
  paymentSuccessHandler,
} from './payment.controller.js';
import {
  initPaymentBodySchema,
  listPaymentsQuerySchema,
  receiptOrderIdParamSchema,
} from './payment.validation.js';

import { userRateLimit } from '../../middlewares/rate-limit.middleware.js';

const router = Router();

// Session init: the order's buyer (service re-checks ownership + state).
router.post(
  '/init',
  authenticate,
  authorize('user', 'seller'),
  userRateLimit(10, 'Too many payment attempts. Try again in an hour.'),
  validateRequest({ body: initPaymentBodySchema }),
  initPaymentHandler,
);

// Gateway callbacks (form-encoded; parsed by express.urlencoded in app.ts).
router.post('/success', paymentSuccessHandler);
router.post('/fail', paymentFailHandler);
router.post('/cancel', paymentCancelHandler);
router.post('/ipn', paymentIpnHandler);

// Admin transaction ledger.
router.get(
  '/',
  authenticate,
  authorize('admin'),
  validateRequest({ query: listPaymentsQuerySchema }),
  listPaymentsHandler,
);

// Structured receipt for a paid order (buyer or admin, in the service);
// ?format=pdf (or the /pdf suffix) returns the PDF invoice instead.
router.get(
  '/receipt/:orderId',
  authenticate,
  validateRequest({ params: receiptOrderIdParamSchema }),
  getReceiptHandler,
);

router.get(
  '/receipt/:orderId/pdf',
  authenticate,
  validateRequest({ params: receiptOrderIdParamSchema }),
  getReceiptHandler,
);

router.get(
  '/invoice/:orderId/pdf',
  authenticate,
  validateRequest({ params: receiptOrderIdParamSchema }),
  getReceiptHandler,
);

export const paymentRouter = router;
