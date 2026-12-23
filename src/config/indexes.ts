// Every module's MongoDB indexes, including the unique ones duplicate
// prevention depends on. createIndex is a no-op when the index exists.

import { ensureCategoryIndexes } from '../modules/categories/category.service.js';
import { ensureListingIndexes } from '../modules/listings/listing.service.js';
import { ensureMessagingIndexes } from '../modules/messaging/message.service.js';
import { ensureNotificationIndexes } from '../modules/notifications/notification.service.js';
import { ensureOrderIndexes } from '../modules/orders/order.service.js';
import { ensurePaymentIndexes } from '../modules/payments/payment.service.js';
import { ensurePromotionIndexes } from '../modules/promotions/promotion.service.js';
import { ensureReviewIndexes } from '../modules/reviews/review.service.js';
import { ensureSellerApplicationIndexes } from '../modules/seller-applications/seller-application.service.js';
import { ensureUserIndexes } from '../modules/users/user.service.js';

export async function ensureIndexes(): Promise<void> {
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
}
