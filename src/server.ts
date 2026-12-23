// Server startup entrypoint (listen and graceful shutdown), kept separate
// from app.ts (docs/02 §3.2, docs/03 §3).

import { createServer, type Server } from 'node:http';
import app from './app.js';
import { connectDb, disconnectDb } from './config/db.js';
import { env } from './config/env.js';
import { ensureCategoryIndexes } from './modules/categories/category.service.js';
import { ensureListingIndexes } from './modules/listings/listing.service.js';
import { ensureOrderIndexes } from './modules/orders/order.service.js';
import { ensurePaymentIndexes } from './modules/payments/payment.service.js';
import { ensureReviewIndexes } from './modules/reviews/review.service.js';
import { ensureSellerApplicationIndexes } from './modules/seller-applications/seller-application.service.js';
import { ensureMessagingIndexes } from './modules/messaging/message.service.js';
import { ensureNotificationIndexes } from './modules/notifications/notification.service.js';
import { ensurePromotionIndexes } from './modules/promotions/promotion.service.js';
import { initSocketServer } from './modules/messaging/socket.js';
import { ensureUserIndexes } from './modules/users/user.service.js';

let server: Server | undefined;

async function bootstrap(): Promise<void> {
  await connectDb();
  await Promise.all([
    ensureCategoryIndexes(),
    ensureListingIndexes(),
    ensureMessagingIndexes(),
    ensureNotificationIndexes(),
    ensurePromotionIndexes(),
    ensureOrderIndexes(),
    ensurePaymentIndexes(),
    ensureReviewIndexes(),
    ensureSellerApplicationIndexes(),
    ensureUserIndexes(),
  ]);

  // HTTP server shared by Express and Socket.IO (messaging).
  const httpServer = createServer(app);
  initSocketServer(httpServer);

  server = httpServer.listen(env.PORT, () => {
    console.log(`Server listening on port ${env.PORT} (${env.NODE_ENV})`);
  });
}

async function gracefulShutdown(signal: string): Promise<void> {
  console.log(`${signal} received, shutting down gracefully...`);

  const forceExitTimer = setTimeout(() => {
    console.error('Graceful shutdown timed out, forcing exit.');
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  if (!server) {
    process.exit(0);
  }

  server.close(async () => {
    await disconnectDb();
    process.exit(0);
  });
}

process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT');
});

bootstrap().catch((error: unknown) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
