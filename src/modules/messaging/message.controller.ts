// Messaging HTTP handlers. Identity always comes from req.user; the
// service derives sender/recipient/participants and enforces them.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  createConversation,
  createMessage,
  getConversation,
  getUnreadCount,
  listConversations,
  listMessages,
  markConversationRead,
  type Actor,
} from './message.service.js';
import type {
  ConversationMessageInput,
  CreateConversationInput,
  ListConversationsQuery,
  ListMessagesQuery,
  SendMessageInput,
} from './message.validation.js';

function actorOf(req: { user?: { id: string; role: string } }): Actor {
  return { id: req.user?.id as string, role: req.user?.role ?? 'user' };
}

export const createConversationHandler = catchAsync(async (req, res) => {
  const { conversation, created } = await createConversation(
    actorOf(req),
    req.body as CreateConversationInput,
  );
  sendResponse(
    res,
    created ? 201 : 200,
    created ? 'Conversation created' : 'Conversation retrieved',
    conversation,
  );
});

export const listConversationsHandler = catchAsync(async (req, res) => {
  const { data, meta } = await listConversations(
    req.user?.id as string,
    req.query as unknown as ListConversationsQuery,
  );
  sendResponse(res, 200, 'Conversations retrieved successfully', data, meta);
});

export const getConversationHandler = catchAsync(async (req, res) => {
  const data = await getConversation(req.params.id as string, req.user?.id as string);
  sendResponse(res, 200, 'Conversation retrieved successfully', data);
});

export const listMessagesHandler = catchAsync(async (req, res) => {
  const { data, meta } = await listMessages(
    req.params.id as string,
    req.user?.id as string,
    req.query as unknown as ListMessagesQuery,
  );
  sendResponse(res, 200, 'Messages retrieved successfully', data, meta);
});

export const sendConversationMessageHandler = catchAsync(async (req, res) => {
  const input = req.body as ConversationMessageInput;
  const data = await createMessage(actorOf(req), {
    content: input.content,
    conversationId: req.params.id as string,
  });
  sendResponse(res, 201, 'Message sent', data);
});

export const sendDirectMessageHandler = catchAsync(async (req, res) => {
  const data = await createMessage(actorOf(req), req.body as SendMessageInput);
  sendResponse(res, 201, 'Message sent', data);
});

export const markConversationReadHandler = catchAsync(async (req, res) => {
  const data = await markConversationRead(
    req.params.id as string,
    req.user?.id as string,
  );
  sendResponse(res, 200, 'Conversation marked as read', data);
});

export const unreadCountHandler = catchAsync(async (req, res) => {
  const count = await getUnreadCount(req.user?.id as string);
  sendResponse(res, 200, 'Unread count retrieved', { count, unreadCount: count });
});
