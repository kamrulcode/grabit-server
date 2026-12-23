// Socket.IO emitter bridge. The HTTP server owner (server.ts, or tests)
// registers the Socket.IO instance once at startup; services emit through
// these helpers without importing socket.io or the socket setup module,
// which keeps the layering route → controller/service → driver intact
// and lets REST-only deployments run with no emitter registered (calls
// become no-ops while persistence still works).

import type { Server as SocketServer } from 'socket.io';

let io: SocketServer | null = null;

export function registerMessagingIo(server: SocketServer): void {
  io = server;
}

export function getMessagingIo(): SocketServer | null {
  return io;
}

export function conversationRoom(conversationId: string): string {
  return `conversation:${conversationId}`;
}

export function userRoom(userId: string): string {
  return `user:${userId}`;
}

export function emitNewMessage(
  conversationId: string,
  recipientId: string,
  message: unknown,
): void {
  if (!io) return;
  io.to(conversationRoom(conversationId)).emit('newMessage', message);
  io.to(conversationRoom(conversationId)).emit('message', message);
  io.to(userRoom(recipientId)).emit('newMessage', message);
  io.to(userRoom(recipientId)).emit('message', message);
}

export function emitMessagesRead(conversationId: string, payload: unknown): void {
  if (!io) return;
  io.to(conversationRoom(conversationId)).emit('messagesRead', payload);
  io.to(conversationRoom(conversationId)).emit('messageRead', payload);
}
