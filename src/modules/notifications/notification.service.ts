// In-app notification reads (docs/08 §11). Notifications are created only
// by services (never by a client-facing POST) and always scoped to
// `recipientId = token user` — another user's notification is not
// readable or mutable through any of these functions.

import { ObjectId, type Collection } from 'mongodb';
import { getDb } from '../../config/db.js';
import type { PaginationMeta } from '../../utils/api-response.js';
import { AppError } from '../../utils/app-error.js';
import type { ListNotificationsQuery } from './notification.validation.js';

export interface NotificationDocument {
  _id: ObjectId;
  recipientId: ObjectId;
  type: string;
  title: string;
  message: string;
  link?: string;
  relatedId?: ObjectId;
  isRead: boolean;
  createdAt: Date;
}

export interface NotificationResponse {
  _id: ObjectId;
  type: string;
  title: string;
  message: string;
  link: string | null;
  relatedId: ObjectId | null;
  isRead: boolean;
  createdAt: Date;
}

function notifications(): Collection<NotificationDocument> {
  return getDb().collection<NotificationDocument>('notifications');
}

export async function ensureNotificationIndexes(): Promise<void> {
  await Promise.all([
    notifications().createIndex({ recipientId: 1, createdAt: -1 }),
    notifications().createIndex({ recipientId: 1, isRead: 1, createdAt: -1 }),
  ]);
}

function toResponse(doc: NotificationDocument): NotificationResponse {
  return {
    _id: doc._id,
    type: doc.type,
    title: doc.title,
    message: doc.message,
    link: doc.link ?? null,
    relatedId: doc.relatedId ?? null,
    isRead: doc.isRead,
    createdAt: doc.createdAt,
  };
}

export async function listNotifications(
  userId: string,
  query: ListNotificationsQuery,
): Promise<{ data: NotificationResponse[]; meta: PaginationMeta }> {
  const filter = { recipientId: new ObjectId(userId) };
  const col = notifications();
  const [docs, total] = await Promise.all([
    col
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .toArray(),
    col.countDocuments(filter),
  ]);
  return {
    data: docs.map(toResponse),
    meta: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
    },
  };
}

export async function getUnreadNotificationCount(userId: string): Promise<number> {
  return notifications().countDocuments({
    recipientId: new ObjectId(userId),
    isRead: false,
  });
}

export async function markNotificationRead(
  id: string,
  userId: string,
): Promise<NotificationResponse> {
  const doc = await notifications().findOne({ _id: new ObjectId(id) });
  if (!doc) throw new AppError('Notification not found', 404);
  if (doc.recipientId.toHexString() !== userId) {
    throw new AppError('You do not own this notification', 403);
  }
  const updated = await notifications().findOneAndUpdate(
    { _id: doc._id, recipientId: doc.recipientId, isRead: false },
    { $set: { isRead: true } },
    { returnDocument: 'after' },
  );
  return toResponse(updated ?? doc);
}

export async function markAllNotificationsRead(
  userId: string,
): Promise<{ markedRead: number; updatedCount: number; unreadCount: number }> {
  const result = await notifications().updateMany(
    { recipientId: new ObjectId(userId), isRead: false },
    { $set: { isRead: true } },
  );
  const unreadCount = await getUnreadNotificationCount(userId);
  return {
    markedRead: result.modifiedCount,
    updatedCount: result.modifiedCount,
    unreadCount,
  };
}
