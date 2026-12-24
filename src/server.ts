// Server startup entrypoint (listen and graceful shutdown), kept separate
// from app.ts (docs/02 §3.2, docs/03 §3).

import { createServer } from 'node:http';
import type { Server as SocketServer } from 'socket.io';
import app from './app.js';
import { connectDb, disconnectDb } from './config/db.js';
import { env } from './config/env.js';
import { ensureIndexes } from './config/indexes.js';
import { initSocketServer } from './modules/messaging/socket.js';

let io: SocketServer | undefined;
let stopping = false;

async function bootstrap(): Promise<void> {
  await connectDb();
  await ensureIndexes();

  // HTTP server shared by Express and Socket.IO (messaging).
  const httpServer = createServer(app);
  io = initSocketServer(httpServer);

  httpServer.listen(env.PORT, () => {
    console.log(`Server listening on port ${env.PORT} (${env.NODE_ENV})`);
  });
}

async function gracefulShutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down gracefully...`);

  const forceExitTimer = setTimeout(() => {
    console.error('Graceful shutdown timed out, forcing exit.');
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  // Closing Socket.IO drops its sockets, which would otherwise hold the HTTP
  // server open, then waits for requests in flight. Only then is the database
  // let go.
  await io?.close();
  await disconnectDb();
  process.exit(0);
}

process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT');
});

bootstrap().catch((error: unknown) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
