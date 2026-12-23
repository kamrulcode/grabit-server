// Messaging validation. Participant identity always comes from the token
// (REST) or the verified socket handshake — sender/buyer ids in bodies
// are stripped by these allowlist schemas and ignored.

import { z } from 'zod';
import {
  limitQuerySchema,
  objectIdSchema,
  pageQuerySchema,
} from '../../utils/validation.js';

// A conversation starts from a listing (seller derived from it) or,
// failing that, an explicit counterpart. Aliases receiverId/recipientId
// are accepted for the counterpart; listingId is the common case.
export const createConversationBodySchema = z
  .object({
    listingId: objectIdSchema.optional(),
    sellerId: objectIdSchema.optional(),
    receiverId: objectIdSchema.optional(),
    recipientId: objectIdSchema.optional(),
  })
  .transform((value) => ({
    listingId: value.listingId,
    counterpartId: value.sellerId ?? value.receiverId ?? value.recipientId,
  }))
  .refine((value) => value.listingId !== undefined || value.counterpartId !== undefined, {
    message: 'listingId or a recipient id is required',
  });

export const sendMessageBodySchema = z
  .object({
    content: z.string().trim().min(1).max(2000),
    conversationId: objectIdSchema.optional(),
    listingId: objectIdSchema.optional(),
    receiverId: objectIdSchema.optional(),
    recipientId: objectIdSchema.optional(),
    sellerId: objectIdSchema.optional(),
  })
  .transform((value) => ({
    content: value.content,
    conversationId: value.conversationId,
    listingId: value.listingId,
    counterpartId:
      value.receiverId ?? value.recipientId ?? value.sellerId,
  }))
  .refine(
    (value) =>
      value.conversationId !== undefined ||
      value.listingId !== undefined ||
      value.counterpartId !== undefined,
    {
      message:
        'conversationId, listingId, or a recipient id is required',
    },
  );

export const conversationIdParamSchema = z.object({
  id: objectIdSchema,
});

export const conversationMessageBodySchema = z.object({
  content: z.string().trim().min(1).max(2000),
});

export const listConversationsQuerySchema = z.object({
  page: pageQuerySchema,
  limit: limitQuerySchema(20),
});

export const listMessagesQuerySchema = z.object({
  page: pageQuerySchema,
  limit: limitQuerySchema(50),
});

export type CreateConversationInput = z.infer<
  typeof createConversationBodySchema
>;
export type SendMessageInput = z.infer<typeof sendMessageBodySchema>;
export type ListConversationsQuery = z.infer<
  typeof listConversationsQuerySchema
>;
export type ListMessagesQuery = z.infer<typeof listMessagesQuerySchema>;
export type ConversationMessageInput = z.infer<
  typeof conversationMessageBodySchema
>;
