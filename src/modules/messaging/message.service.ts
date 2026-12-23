// Buyer↔seller messaging business logic (docs/01 §6.7 optional feature;
// no REST surface was documented, so this follows the conventional
// conversations/messages shape, with Socket.IO delivery on top).
//
// Invariants enforced here — every read AND write path:
//  - Both conversations are persisted (`conversations` + `messages`
//    collections); sockets only deliver, the database is the record.
//  - The caller must be a participant of the conversation (derived from
//    the verified token/handshake, never from the payload). Non-
//    participants get 403 on REST reads/writes and are never joined to
//    the socket room, so they cannot observe traffic either.
//  - Sender identity is server-derived: senderId is the caller,
//    recipientId is always the OTHER participant.
//  - One conversation per (listing, buyer, seller) — a unique index is
//    the race-proof guarantee; starting again returns the existing one.
//  - Unread state is per-message (`readAt`/`isRead` on the recipient's
//    copies), so unread counts are an indexed count, not a scan.

import { ObjectId, type Collection, type Document } from 'mongodb';
import { getDb } from '../../config/db.js';
import type { ListingDocument } from '../listings/listing.service.js';
import type { PaginationMeta } from '../../utils/api-response.js';
import { AppError } from '../../utils/app-error.js';
import {
  emitMessagesRead,
  emitNewMessage,
} from './messaging.events.js';
import type {
  CreateConversationInput,
  ListConversationsQuery,
  ListMessagesQuery,
} from './message.validation.js';

export interface ConversationDocument {
  _id: ObjectId;
  listingId: ObjectId | null;
  buyerId: ObjectId;
  sellerId: ObjectId;
  participants: ObjectId[];
  lastMessageAt: Date;
  lastMessagePreview?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface MessageDocument {
  _id: ObjectId;
  conversationId: ObjectId;
  listingId: ObjectId | null;
  senderId: ObjectId;
  recipientId: ObjectId;
  content: string;
  isRead: boolean;
  readAt: Date | null;
  createdAt: Date;
}

interface PartyDocument {
  _id: ObjectId;
  name?: string;
  email?: string;
  image?: string;
  profileImage?: string;
  businessName?: string;
}

export interface PartySummary {
  _id: ObjectId;
  name?: string;
  profileImage?: string;
  businessName?: string;
}

export interface ConversationResponse {
  _id: ObjectId;
  listingId: ObjectId | null;
  buyerId: ObjectId;
  sellerId: ObjectId;
  participants: ObjectId[];
  listing: {
    _id: ObjectId;
    title: string;
    image: string | null;
    price: number;
    status: string;
  } | null;
  otherUser: PartySummary | null;
  lastMessage: {
    content: string;
    preview: string;
    senderId: ObjectId;
    createdAt: Date;
  } | null;
  lastMessageAt: Date;
  unreadCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface MessageResponse {
  _id: ObjectId;
  conversationId: ObjectId;
  listingId: ObjectId | null;
  senderId: ObjectId;
  recipientId: ObjectId;
  content: string;
  isRead: boolean;
  readAt: Date | null;
  createdAt: Date;
  sender: PartySummary | null;
}

export interface Actor {
  id: string;
  role: string;
}

// The transformed REST/socket payload: exactly one addressing mode
// (conversationId, listingId, or counterpartId) must be present —
// enforced by the validators and re-checked in resolveConversationForSend.
export interface SendMessageRequest {
  content: string;
  conversationId?: string;
  listingId?: string;
  counterpartId?: string;
}

function conversations(): Collection<ConversationDocument> {
  return getDb().collection<ConversationDocument>('conversations');
}

function messages(): Collection<MessageDocument> {
  return getDb().collection<MessageDocument>('messages');
}

export async function ensureMessagingIndexes(): Promise<void> {
  await Promise.all([
    conversations().createIndex(
      { buyerId: 1, sellerId: 1, listingId: 1 },
      { unique: true, name: 'one_conversation_per_buyer_seller_listing' },
    ),
    conversations().createIndex({ participants: 1, lastMessageAt: -1 }),
    conversations().createIndex({ listingId: 1 }),
    messages().createIndex({ conversationId: 1, createdAt: 1 }),
    messages().createIndex({ recipientId: 1, readAt: 1 }),
  ]);
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 11000
  );
}

async function fetchUsersByIds(
  ids: ObjectId[],
): Promise<Map<string, PartyDocument>> {
  const byId = new Map<string, PartyDocument>();
  const unique = [...new Map(ids.map((id) => [id.toHexString(), id])).values()];
  if (unique.length === 0) return byId;
  for (const name of ['users', 'user'] as const) {
    const missing = unique.filter((id) => !byId.has(id.toHexString()));
    if (missing.length === 0) break;
    for (const doc of await getDb()
      .collection<PartyDocument>(name)
      .find({ _id: { $in: missing } })
      .toArray()) {
      byId.set(doc._id.toHexString(), doc);
    }
  }
  return byId;
}

function toParty(doc: PartyDocument | undefined, id: ObjectId): PartySummary | null {
  if (!doc) return null;
  const party: PartySummary = { _id: doc._id ?? id };
  if (doc.name !== undefined) party.name = doc.name;
  const profileImage = doc.profileImage ?? doc.image;
  if (profileImage !== undefined) party.profileImage = profileImage;
  if (doc.businessName !== undefined) party.businessName = doc.businessName;
  return party;
}

async function buildConversationResponses(
  docs: ConversationDocument[],
  viewerId: string,
): Promise<ConversationResponse[]> {
  if (docs.length === 0) return [];
  const db = getDb();
  const viewerOid = new ObjectId(viewerId);

  const otherIds = docs.map((d) =>
    d.buyerId.toHexString() === viewerId ? d.sellerId : d.buyerId,
  );
  const listingIds = [
    ...new Set(
      docs
        .map((d) => d.listingId?.toHexString())
        .filter((id): id is string => Boolean(id)),
    ),
  ].map((hex) => new ObjectId(hex));
  const conversationIds = docs.map((d) => d._id);

  const [userById, listingDocs, unreadRows, lastMessageRows] = await Promise.all([
    fetchUsersByIds(otherIds),
    listingIds.length
      ? db
          .collection<ListingDocument>('listings')
          .find({ _id: { $in: listingIds } })
          .toArray()
      : Promise.resolve([] as ListingDocument[]),
    messages()
      .aggregate<{ _id: ObjectId; count: number }>([
        {
          $match: {
            conversationId: { $in: conversationIds },
            recipientId: viewerOid,
            readAt: null,
          },
        },
        { $group: { _id: '$conversationId', count: { $sum: 1 } } },
      ])
      .toArray(),
    messages()
      .aggregate<MessageDocument>([
        { $match: { conversationId: { $in: conversationIds } } },
        { $sort: { createdAt: -1, _id: -1 } },
        {
          $group: {
            _id: '$conversationId',
            content: { $first: '$content' },
            senderId: { $first: '$senderId' },
            createdAt: { $first: '$createdAt' },
          },
        },
      ])
      .toArray(),
  ]);

  const listingById = new Map(listingDocs.map((l) => [l._id.toHexString(), l]));
  const unreadById = new Map(
    unreadRows.map((r) => [r._id.toHexString(), r.count]),
  );
  const lastById = new Map(
    lastMessageRows.map((r) => [r._id.toHexString(), r]),
  );

  return docs.map((conversation) => {
    const otherId =
      conversation.buyerId.toHexString() === viewerId
        ? conversation.sellerId
        : conversation.buyerId;
    const listing = conversation.listingId
      ? listingById.get(conversation.listingId.toHexString())
      : undefined;
    const last = lastById.get(conversation._id.toHexString());

    const response: ConversationResponse = {
      _id: conversation._id,
      listingId: conversation.listingId,
      buyerId: conversation.buyerId,
      sellerId: conversation.sellerId,
      participants: conversation.participants,
      listing: listing
        ? {
            _id: listing._id,
            title: listing.title,
            image: listing.images[0] ?? null,
            price: listing.price,
            status: listing.status,
          }
        : null,
      otherUser: toParty(userById.get(otherId.toHexString()), otherId),
      lastMessage: last
        ? {
            content: last.content,
            preview: last.content.slice(0, 100),
            senderId: last.senderId,
            createdAt: last.createdAt,
          }
        : conversation.lastMessagePreview
          ? {
              content: conversation.lastMessagePreview,
              preview: conversation.lastMessagePreview,
              senderId: conversation.buyerId,
              createdAt: conversation.lastMessageAt,
            }
          : null,
      lastMessageAt: conversation.lastMessageAt,
      unreadCount: unreadById.get(conversation._id.toHexString()) ?? 0,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    };
    return response;
  });
}

async function buildMessageResponses(
  docs: MessageDocument[],
): Promise<MessageResponse[]> {
  if (docs.length === 0) return [];
  const senderIds = docs.map((d) => d.senderId);
  const senderById = await fetchUsersByIds(senderIds);
  return docs.map((message) => ({
    _id: message._id,
    conversationId: message.conversationId,
    listingId: message.listingId,
    senderId: message.senderId,
    recipientId: message.recipientId,
    content: message.content,
    isRead: message.isRead,
    readAt: message.readAt,
    createdAt: message.createdAt,
    sender: toParty(
      senderById.get(message.senderId.toHexString()),
      message.senderId,
    ),
  }));
}

function assertParticipant(
  conversation: ConversationDocument,
  userId: string,
): void {
  const isParticipant = conversation.participants.some(
    (id) => id.toHexString() === userId,
  );
  if (!isParticipant) {
    throw new AppError('You are not a participant of this conversation', 403);
  }
}

async function loadConversationOr404(
  id: string,
): Promise<ConversationDocument> {
  if (!ObjectId.isValid(id)) throw new AppError('Conversation not found', 404);
  const conversation = await conversations().findOne({ _id: new ObjectId(id) });
  if (!conversation) throw new AppError('Conversation not found', 404);
  return conversation;
}

export async function loadParticipantConversation(
  id: string,
  userId: string,
): Promise<ConversationDocument> {
  const conversation = await loadConversationOr404(id);
  assertParticipant(conversation, userId);
  return conversation;
}

function paginate(total: number, page: number, limit: number): PaginationMeta {
  return {
    page,
    limit,
    total,
    totalPages: total === 0 ? 0 : Math.ceil(total / limit),
  };
}

// ---------------------------------------------------------------------------
// Conversation creation (find-or-create per buyer+seller+listing)
// ---------------------------------------------------------------------------

async function findOrCreateConversation(input: {
  listingId: ObjectId | null;
  buyerId: ObjectId;
  sellerId: ObjectId;
}): Promise<{ conversation: ConversationDocument; created: boolean }> {
  const existing = await conversations().findOne({
    buyerId: input.buyerId,
    sellerId: input.sellerId,
    listingId: input.listingId,
  });
  if (existing) return { conversation: existing, created: false };

  const now = new Date();
  const document: ConversationDocument = {
    _id: new ObjectId(),
    listingId: input.listingId,
    buyerId: input.buyerId,
    sellerId: input.sellerId,
    participants: [input.buyerId, input.sellerId],
    lastMessageAt: now,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await conversations().insertOne(document);
    return { conversation: document, created: true };
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const raced = await conversations().findOne({
      buyerId: input.buyerId,
      sellerId: input.sellerId,
      listingId: input.listingId,
    });
    if (!raced) throw error;
    return { conversation: raced, created: false };
  }
}

export async function createConversation(
  actor: Actor,
  input: CreateConversationInput,
): Promise<{ conversation: ConversationResponse; created: boolean }> {
  const actorOid = new ObjectId(actor.id);
  let buyerId: ObjectId;
  let sellerId: ObjectId;
  let listingId: ObjectId | null = null;

  if (input.listingId) {
    listingId = new ObjectId(input.listingId);
    const listing = await getDb()
      .collection<ListingDocument>('listings')
      .findOne({ _id: listingId });
    if (!listing || listing.isDeleted) {
      throw new AppError('Listing not found', 404);
    }
    if (listing.sellerId.toHexString() === actor.id) {
      throw new AppError('You cannot start a conversation on your own listing', 403);
    }
    sellerId = listing.sellerId;
    buyerId = actorOid;
    if (input.counterpartId && input.counterpartId !== sellerId.toHexString()) {
      throw new AppError('Listing does not belong to that seller', 409);
    }
  } else if (input.counterpartId) {
    const counterpart = new ObjectId(input.counterpartId);
    if (counterpart.toHexString() === actor.id) {
      throw new AppError('You cannot message yourself', 403);
    }
    if (actor.role === 'seller') {
      sellerId = actorOid;
      buyerId = counterpart;
    } else {
      buyerId = actorOid;
      sellerId = counterpart;
    }
  } else {
    throw new AppError('listingId or a recipient id is required', 422);
  }

  const { conversation, created } = await findOrCreateConversation({
    listingId,
    buyerId,
    sellerId,
  });
  const [response] = await buildConversationResponses([conversation], actor.id);
  return { conversation: response as ConversationResponse, created };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listConversations(
  userId: string,
  query: ListConversationsQuery,
): Promise<{ data: ConversationResponse[]; meta: PaginationMeta }> {
  const filter = { participants: new ObjectId(userId) };
  const col = conversations();
  const [docs, total] = await Promise.all([
    col
      .find(filter)
      .sort({ lastMessageAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .toArray(),
    col.countDocuments(filter),
  ]);
  return {
    data: await buildConversationResponses(docs, userId),
    meta: paginate(total, query.page, query.limit),
  };
}

export async function getConversation(
  id: string,
  userId: string,
): Promise<ConversationResponse> {
  const conversation = await loadParticipantConversation(id, userId);
  const [response] = await buildConversationResponses([conversation], userId);
  return response as ConversationResponse;
}

export async function listMessages(
  conversationId: string,
  userId: string,
  query: ListMessagesQuery,
): Promise<{ data: MessageResponse[]; meta: PaginationMeta }> {
  const conversation = await loadParticipantConversation(conversationId, userId);
  const filter = { conversationId: conversation._id };
  const col = messages();
  const [docsDesc, total] = await Promise.all([
    col
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .toArray(),
    col.countDocuments(filter),
  ]);
  // Present a page in chronological order for chat UIs.
  const docs = [...docsDesc].reverse();
  return { data: await buildMessageResponses(docs), meta: paginate(total, query.page, query.limit) };
}

export async function getUnreadCount(userId: string): Promise<number> {
  return messages().countDocuments({
    recipientId: new ObjectId(userId),
    readAt: null,
  });
}

// ---------------------------------------------------------------------------
// Sending + read receipts
// ---------------------------------------------------------------------------

async function resolveConversationForSend(
  actor: Actor,
  input: SendMessageRequest,
): Promise<ConversationDocument> {
  if (input.conversationId) {
    return loadParticipantConversation(input.conversationId, actor.id);
  }

  if (input.listingId) {
    const listingId = new ObjectId(input.listingId);
    const listing = await getDb()
      .collection<ListingDocument>('listings')
      .findOne({ _id: listingId });
    if (!listing || listing.isDeleted) {
      throw new AppError('Listing not found', 404);
    }
    const actorOid = new ObjectId(actor.id);
    let buyerId: ObjectId;
    let sellerId: ObjectId;
    if (listing.sellerId.toHexString() === actor.id) {
      // The seller writing first needs to name the buyer.
      if (!input.counterpartId) {
        throw new AppError(
          'receiverId is required when the seller starts a conversation',
          422,
        );
      }
      sellerId = actorOid;
      buyerId = new ObjectId(input.counterpartId);
    } else {
      buyerId = actorOid;
      sellerId = listing.sellerId;
    }
    const { conversation } = await findOrCreateConversation({
      listingId,
      buyerId,
      sellerId,
    });
    return conversation;
  }

  if (input.counterpartId) {
    const counterpart = new ObjectId(input.counterpartId);
    if (counterpart.toHexString() === actor.id) {
      throw new AppError('You cannot message yourself', 403);
    }
    const actorOid = new ObjectId(actor.id);
    const buyerId = actor.role === 'seller' ? counterpart : actorOid;
    const sellerId = actor.role === 'seller' ? actorOid : counterpart;
    const { conversation } = await findOrCreateConversation({
      listingId: null,
      buyerId,
      sellerId,
    });
    return conversation;
  }

  throw new AppError(
    'conversationId, listingId, or a recipient id is required',
    422,
  );
}

export async function createMessage(
  actor: Actor,
  input: SendMessageRequest,
): Promise<MessageResponse> {
  const conversation = await resolveConversationForSend(actor, input);
  const recipientId =
    conversation.buyerId.toHexString() === actor.id
      ? conversation.sellerId
      : conversation.buyerId;

  const now = new Date();
  const document: MessageDocument = {
    _id: new ObjectId(),
    conversationId: conversation._id,
    listingId: conversation.listingId,
    senderId: new ObjectId(actor.id),
    recipientId,
    content: input.content,
    isRead: false,
    readAt: null,
    createdAt: now,
  };
  await messages().insertOne(document);
  await conversations().findOneAndUpdate(
    { _id: conversation._id },
    {
      $set: {
        lastMessageAt: now,
        lastMessagePreview: input.content.slice(0, 100),
        updatedAt: now,
      },
    },
  );

  const [response] = await buildMessageResponses([document]);
  const messageResponse = response as MessageResponse;
  emitNewMessage(
    conversation._id.toHexString(),
    recipientId.toHexString(),
    messageResponse,
  );
  return messageResponse;
}

export async function markConversationRead(
  conversationId: string,
  userId: string,
): Promise<{ conversationId: string; markedRead: number; unreadCount: number }> {
  const conversation = await loadParticipantConversation(conversationId, userId);
  const now = new Date();
  const result = await messages().updateMany(
    {
      conversationId: conversation._id,
      recipientId: new ObjectId(userId),
      readAt: null,
    },
    { $set: { isRead: true, readAt: now } },
  );
  const unreadCount = await getUnreadCount(userId);
  emitMessagesRead(conversation._id.toHexString(), {
    conversationId: conversation._id.toHexString(),
    readerId: userId,
    markedRead: result.modifiedCount,
    readAt: now,
  });
  return {
    conversationId: conversation._id.toHexString(),
    markedRead: result.modifiedCount,
    unreadCount,
  };
}
