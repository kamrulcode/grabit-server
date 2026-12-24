// MongoDB connection using the official mongodb driver.
// One client per process, shared by all modules: opened at startup on a
// persistent server (server.ts) or by the first request on Vercel, and closed
// only on shutdown. The driver reconnects it by itself after an interruption.

import { attachDatabasePool } from '@vercel/functions';
import { MongoClient, type Db } from 'mongodb';
import { env } from './env.js';

let client: MongoClient | null = null;
let database: Db | null = null;

let connecting: Promise<Db> | null = null;

async function openConnection(): Promise<Db> {
  const next = new MongoClient(env.MONGODB_URI, {
    maxPoolSize: env.MONGODB_MAX_POOL_SIZE ?? 10,
    // Short on Vercel so idle sockets are gone before an instance is
    // suspended; longer on a persistent server to avoid needless reconnects.
    maxIdleTimeMS: env.VERCEL ? 5_000 : 60_000,
    // Long enough to ride out an Atlas primary election.
    serverSelectionTimeoutMS: 10_000,
    connectTimeoutMS: 10_000,
    waitQueueTimeoutMS: 10_000,
  });
  // Keeps a Vercel instance awake until its idle connections are released.
  attachDatabasePool(next);
  try {
    await next.connect();
  } catch (error) {
    await next.close();
    throw error;
  }
  client = next;
  // Not taken from the URI. Must match the client app's database.
  database = next.db(env.MONGODB_DB_NAME ?? 'grabit');
  console.log(`MongoDB connected (database: ${database.databaseName})`);
  return database;
}

// Concurrent callers share one attempt; a failed attempt is retried by the
// next caller.
export function connectDb(): Promise<Db> {
  if (database) return Promise.resolve(database);
  connecting ??= openConnection().finally(() => {
    connecting = null;
  });
  return connecting;
}

export function getDb(): Db {
  if (!database) {
    throw new Error('Database is not connected. Call connectDb() first.');
  }
  return database;
}

export function getClient(): MongoClient {
  if (!client) {
    throw new Error('Database is not connected. Call connectDb() first.');
  }
  return client;
}

export async function pingDb(): Promise<void> {
  if (!client || !database) {
    throw new Error('Database is not connected.');
  }
  await database.admin().ping();
}

export async function disconnectDb(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
    database = null;
  }
}
