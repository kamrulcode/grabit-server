// Single router registry mounted under /api/v1 (docs/08 §2).
// Feature routers are added here as their modules are implemented.

import { Router, type RequestHandler } from 'express';
import { pingDb } from '../config/db.js';
import { aiAssistantRouter } from '../modules/ai-assistant/ai-assistant.routes.js';
import { analyticsRouter } from '../modules/analytics/analytics.routes.js';
import { categoryRouter } from '../modules/categories/category.routes.js';
import { listingRouter } from '../modules/listings/listing.routes.js';
import {
  conversationsRouter,
  messagesRouter,
} from '../modules/messaging/message.routes.js';
import { notificationRouter } from '../modules/notifications/notification.routes.js';
import { promotionRouter } from '../modules/promotions/promotion.routes.js';
import { orderRouter } from '../modules/orders/order.routes.js';
import { paymentRouter } from '../modules/payments/payment.routes.js';
import { reviewRouter } from '../modules/reviews/review.routes.js';
import { wishlistRouter } from '../modules/wishlist/wishlist.routes.js';
import { sellerApplicationRouter } from '../modules/seller-applications/seller-application.routes.js';
import { uploadRouter } from '../modules/uploads/upload.routes.js';
import { userRouter } from '../modules/users/user.routes.js';
import { catchAsync } from '../utils/catch-async.js';
import { sendResponse, type ApiErrorResponse } from '../utils/api-response.js';

export const healthHandler: RequestHandler = catchAsync(async (_req, res) => {
  try {
    await pingDb();
    sendResponse(res, 200, 'OK', {
      status: 'ok',
      database: 'connected',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  } catch {
    const body: ApiErrorResponse = {
      success: false,
      message: 'Service unavailable',
      errors: [{ field: 'database', message: 'Database unavailable' }],
    };
    res.status(503).json(body);
  }
});

const router = Router();

router.get('/health', healthHandler);
router.use('/analytics', analyticsRouter);
router.use('/ai', aiAssistantRouter);
router.use('/categories', categoryRouter);
router.use('/listings', listingRouter);
router.use('/orders', orderRouter);
router.use('/payments', paymentRouter);
router.use('/reviews', reviewRouter);
router.use('/conversations', conversationsRouter);
router.use('/messages', messagesRouter);
router.use('/notifications', notificationRouter);
router.use('/promotions', promotionRouter);
router.use('/wishlist', wishlistRouter);
router.use('/seller-applications', sellerApplicationRouter);
router.use('/users', userRouter);
router.use('/uploads', uploadRouter);

export const apiRouter = router;
