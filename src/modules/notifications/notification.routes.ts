// Notification endpoint definitions (docs/08 §11). Static segments
// (unread-count, read-all) are registered before /:id/read.

import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  listNotificationsHandler,
  markAllNotificationsReadHandler,
  markNotificationReadHandler,
  unreadCountHandler,
} from './notification.controller.js';
import {
  listNotificationsQuerySchema,
  notificationIdParamSchema,
} from './notification.validation.js';

const router = Router();

router.get(
  '/',
  authenticate,
  validateRequest({ query: listNotificationsQuerySchema }),
  listNotificationsHandler,
);

router.get('/unread-count', authenticate, unreadCountHandler);

router.patch('/read-all', authenticate, markAllNotificationsReadHandler);

router.patch(
  '/:id/read',
  authenticate,
  validateRequest({ params: notificationIdParamSchema }),
  markNotificationReadHandler,
);

export const notificationRouter = router;
