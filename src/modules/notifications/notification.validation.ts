// Notifications validation (docs/08 §11). Every query is scoped to the
// token user in the service; there is intentionally no recipient filter.

import { z } from 'zod';
import {
  limitQuerySchema,
  objectIdSchema,
  pageQuerySchema,
} from '../../utils/validation.js';

export const notificationIdParamSchema = z.object({
  id: objectIdSchema,
});

export const listNotificationsQuerySchema = z.object({
  page: pageQuerySchema,
  limit: limitQuerySchema(20),
});

export type ListNotificationsQuery = z.infer<
  typeof listNotificationsQuerySchema
>;
