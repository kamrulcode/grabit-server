// Socket.IO realtime layer for buyer↔seller messaging.
//
// Auth: the same Better Auth JWT as REST, presented in the handshake
// (auth.token / auth.accessToken / Authorization header). Verification
// reloads the user from MongoDB exactly like the REST middleware, so
// banned accounts cannot connect. Unauthenticated handshakes are
// rejected before any room logic runs.
//
// Rooms: `user:{id}` (personal delivery) and `conversation:{id}`.
// Joining a conversation room re-verifies PARTICIPATION against the
// database — an outsider's join is refused and they receive nothing.
// Delivery/persistence itself lives in message.service (shared with
// REST), so socket and HTTP sends behave identically.

import type { Server as HttpServer } from 'node:http';
import { Server as SocketServer, type Socket } from 'socket.io';
import { env } from '../../config/env.js';
import {
  verifyAccessToken,
  type AuthenticatedUser,
} from '../../middlewares/auth.middleware.js';
import { AppError } from '../../utils/app-error.js';
import {
  createMessage,
  loadParticipantConversation,
  markConversationRead,
} from './message.service.js';
import {
  conversationRoom,
  registerMessagingIo,
  userRoom,
} from './messaging.events.js';

type Ack = (payload: Record<string, unknown>) => void;

function ackWith(callback: unknown, payload: Record<string, unknown>): void {
  if (typeof callback === 'function') {
    (callback as Ack)(payload);
  }
}

function extractToken(socket: Socket): string | undefined {
  const auth = (socket.handshake.auth ?? {}) as Record<string, unknown>;
  const fromAuth =
    auth.token ?? auth.accessToken ?? auth.access_token ?? auth.authorization;
  if (typeof fromAuth === 'string' && fromAuth.trim()) {
    return fromAuth.replace(/^Bearer\s+/i, '').trim();
  }
  const header = socket.handshake.headers.authorization;
  if (typeof header === 'string' && header.trim()) {
    return header.replace(/^Bearer\s+/i, '').trim();
  }
  return undefined;
}

function payloadId(
  payload: unknown,
  ...keys: string[]
): string | undefined {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof AppError) return error.message;
  return 'Something went wrong';
}

function actorOf(socket: Socket): { id: string; role: string } {
  const user = socket.data.user as AuthenticatedUser;
  return { id: user.id, role: user.role };
}

async function handleJoin(
  socket: Socket,
  payload: unknown,
  callback: unknown,
): Promise<void> {
  const conversationId = payloadId(
    payload,
    'conversationId',
    'conversation_id',
    'id',
  );
  if (!conversationId) {
    ackWith(callback, { success: false, message: 'conversationId is required' });
    return;
  }
  try {
    // Throws 404/403 unless the caller is a participant — outsiders are
    // never joined to the room and observe nothing.
    await loadParticipantConversation(conversationId, socket.data.user.id);
  } catch (error) {
    ackWith(callback, { success: false, message: errorMessage(error) });
    return;
  }
  await socket.join(conversationRoom(conversationId));
  ackWith(callback, { success: true, conversationId });
}

async function handleSend(
  socket: Socket,
  payload: unknown,
  callback: unknown,
): Promise<void> {
  const record =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>)
      : {};
  const content =
    typeof record.content === 'string' ? record.content.trim() : '';
  if (!content || content.length > 2000) {
    ackWith(callback, {
      success: false,
      message: 'Message content must be between 1 and 2000 characters',
    });
    return;
  }
  const conversationId = payloadId(
    record,
    'conversationId',
    'conversation_id',
  );
  const listingId = payloadId(record, 'listingId', 'listing_id');
  const counterpartId = payloadId(
    record,
    'receiverId',
    'recipientId',
    'sellerId',
    'buyerId',
    'counterpartId',
  );
  try {
    const message = await createMessage(actorOf(socket), {
      content,
      conversationId,
      listingId,
      counterpartId,
    });
    // Keep the sender subscribed to replies in this conversation.
    await socket.join(conversationRoom(message.conversationId.toHexString()));
    ackWith(callback, { success: true, message });
  } catch (error) {
    ackWith(callback, { success: false, message: errorMessage(error) });
  }
}

async function handleMarkRead(
  socket: Socket,
  payload: unknown,
  callback: unknown,
): Promise<void> {
  const conversationId = payloadId(
    payload,
    'conversationId',
    'conversation_id',
    'id',
  );
  if (!conversationId) {
    ackWith(callback, { success: false, message: 'conversationId is required' });
    return;
  }
  try {
    const result = await markConversationRead(
      conversationId,
      socket.data.user.id,
    );
    ackWith(callback, { success: true, ...result });
  } catch (error) {
    ackWith(callback, { success: false, message: errorMessage(error) });
  }
}

export function initSocketServer(httpServer: HttpServer): SocketServer {
  const io = new SocketServer(httpServer, {
    cors: {
      origin: env.CLIENT_ORIGIN,
      credentials: true,
    },
  });
  registerMessagingIo(io);

  io.use(async (socket, next) => {
    const token = extractToken(socket);
    if (!token) {
      next(new Error('Unauthorized'));
      return;
    }
    try {
      socket.data.user = await verifyAccessToken(token);
      next();
    } catch {
      next(new Error('Unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user as AuthenticatedUser;
    void socket.join(userRoom(user.id));

    socket.on('joinConversation', (payload: unknown, callback?: unknown) => {
      void handleJoin(socket, payload, callback);
    });
    socket.on('joinRoom', (payload: unknown, callback?: unknown) => {
      void handleJoin(socket, payload, callback);
    });
    socket.on(
      'leaveConversation',
      (payload: unknown, callback?: unknown) => {
        const conversationId = payloadId(
          payload,
          'conversationId',
          'conversation_id',
          'id',
        );
        if (conversationId) {
          void socket.leave(conversationRoom(conversationId));
        }
        ackWith(callback, { success: true });
      },
    );
    socket.on('sendMessage', (payload: unknown, callback?: unknown) => {
      void handleSend(socket, payload, callback);
    });
    socket.on('send_message', (payload: unknown, callback?: unknown) => {
      void handleSend(socket, payload, callback);
    });
    socket.on('markAsRead', (payload: unknown, callback?: unknown) => {
      void handleMarkRead(socket, payload, callback);
    });
    socket.on('markRead', (payload: unknown, callback?: unknown) => {
      void handleMarkRead(socket, payload, callback);
    });
  });

  return io;
}

export const attachSocketServer = initSocketServer;
export const setupSocketServer = initSocketServer;
export default initSocketServer;
