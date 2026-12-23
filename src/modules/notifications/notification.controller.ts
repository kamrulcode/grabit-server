// Notification HTTP handlers: identity from the token only; the service
// scopes every query to the recipient.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  getUnreadNotificationCount,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from './notification.service.js';
import type { ListNotificationsQuery } from './notification.validation.js';

export const listNotificationsHandler = catchAsync(async (req, res) => {
  const { data, meta } = await listNotifications(
    req.user?.id as string,
    req.query as unknown as ListNotificationsQuery,
  );
  sendResponse(res, 200, 'Notifications retrieved successfully', data, meta);
});

export const unreadCountHandler = catchAsync(async (req, res) => {
  const count = await getUnreadNotificationCount(req.user?.id as string);
  sendResponse(res, 200, 'Unread count retrieved', {
    unreadCount: count,
    count,
  });
});

export const markNotificationReadHandler = catchAsync(async (req, res) => {
  const data = await markNotificationRead(
    req.params.id as string,
    req.user?.id as string,
  );
  sendResponse(res, 200, 'Notification marked as read', data);
});

export const markAllNotificationsReadHandler = catchAsync(async (req, res) => {
  const data = await markAllNotificationsRead(req.user?.id as string);
  sendResponse(res, 200, 'All notifications marked as read', data);
});
