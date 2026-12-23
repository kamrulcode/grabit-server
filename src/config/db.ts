// MongoDB connection using the official mongodb driver.
// A single client is created on startup (server.ts) and shared by all modules.

import { MongoClient, type Db } from 'mongodb';
import { env } from './env.js';

let client: MongoClient | null = null;
let database: Db | null = null;

let connecting: Promise<Db> | null = null;

async function openConnection(): Promise<Db> {
  const next = new MongoClient(env.MONGODB_URI, {
    serverSelectionTimeoutMS: 5000,
  });
  try {
    await next.connect();
  } catch (error) {
    await next.close();
    throw error;
  }
  client = next;
  database = next.db();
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
