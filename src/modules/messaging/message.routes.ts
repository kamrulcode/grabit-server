// Messaging endpoint definitions. Every route is authenticated and the
// service enforces participant-only access per conversation; there is no
// route that addresses another user's inbox.

import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  createConversationHandler,
  getConversationHandler,
  listConversationsHandler,
  listMessagesHandler,
  markConversationReadHandler,
  sendConversationMessageHandler,
  sendDirectMessageHandler,
  unreadCountHandler,
} from './message.controller.js';
import {
  conversationIdParamSchema,
  conversationMessageBodySchema,
  createConversationBodySchema,
  listConversationsQuerySchema,
  listMessagesQuerySchema,
  sendMessageBodySchema,
} from './message.validation.js';

const conversationsRouter = Router();

conversationsRouter.get(
  '/unread-count',
  authenticate,
  unreadCountHandler,
);

conversationsRouter.post(
  '/',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ body: createConversationBodySchema }),
  createConversationHandler,
);

conversationsRouter.get(
  '/',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ query: listConversationsQuerySchema }),
  listConversationsHandler,
);

conversationsRouter.get(
  '/:id',
  authenticate,
  validateRequest({ params: conversationIdParamSchema }),
  getConversationHandler,
);

conversationsRouter.get(
  '/:id/messages',
  authenticate,
  validateRequest({
    params: conversationIdParamSchema,
    query: listMessagesQuerySchema,
  }),
  listMessagesHandler,
);

conversationsRouter.post(
  '/:id/messages',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({
    params: conversationIdParamSchema,
    body: conversationMessageBodySchema,
  }),
  sendConversationMessageHandler,
);

const markRead = [
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ params: conversationIdParamSchema }),
  markConversationReadHandler,
] as const;
conversationsRouter.patch('/:id/read', ...markRead);
conversationsRouter.post('/:id/read', ...markRead);

// Direct-send alias surface: POST /messages {listingId|receiverId, content}
// finds-or-creates the conversation and sends in one call.
const messagesRouter = Router();

messagesRouter.get('/unread-count', authenticate, unreadCountHandler);

messagesRouter.post(
  '/',
  authenticate,
  authorize('user', 'seller'),
  validateRequest({ body: sendMessageBodySchema }),
  sendDirectMessageHandler,
);

export { conversationsRouter, messagesRouter };
