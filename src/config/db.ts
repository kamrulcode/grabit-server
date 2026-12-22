// MongoDB connection using the official mongodb driver.
// A single client is created on startup (server.ts) and shared by all modules.

import { MongoClient, type Db } from 'mongodb';
import { env } from './env.js';

let client: MongoClient | null = null;
let database: Db | null = null;

export async function connectDb(): Promise<Db> {
  if (database) {
    return database;
  }

  client = new MongoClient(env.MONGODB_URI, {
    serverSelectionTimeoutMS: 5000,
  });

  await client.connect();
  database = client.db();

  console.log(`MongoDB connected (database: ${database.databaseName})`);
  return database;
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
