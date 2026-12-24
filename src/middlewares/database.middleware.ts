// Serverless hosts (Vercel) import app.ts without ever running server.ts, so
// a request has to be able to open the connection and create the indexes.

import { connectDb } from '../config/db.js';
import { ensureIndexes } from '../config/indexes.js';
import { AppError } from '../utils/app-error.js';
import { catchAsync } from '../utils/catch-async.js';

const INDEX_RETRY_MS = 60_000;

let indexes: Promise<void> | null = null;

// An index that cannot be built (existing duplicate data, a database blip) is
// reported rather than allowed to take every request down, and is retried
// later so this instance does not run without its unique indexes for good.
function ensureIndexesOnce(): Promise<void> {
  indexes ??= ensureIndexes().catch((error: unknown) => {
    console.error('Index creation failed:', error);
    setTimeout(() => {
      indexes = null;
    }, INDEX_RETRY_MS).unref();
  });
  return indexes;
}

export const ensureDatabase = catchAsync(async (_req, _res, next) => {
  try {
    await connectDb();
  } catch (error) {
    // Name and message only: the full driver error dumps cluster topology.
    const { name, message } = error as Error;
    console.error(
      `MongoDB connection failed (${name}: ${message}). Check MONGODB_URI and ` +
        'that the database allows connections from this host.',
    );
    throw new AppError('Service unavailable', 503);
  }
  await ensureIndexesOnce();
  next();
});
