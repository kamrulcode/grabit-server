// Serverless hosts (Vercel) import app.ts without ever running server.ts, so
// a request has to be able to open the connection and create the indexes.

import { connectDb } from '../config/db.js';
import { ensureIndexes } from '../config/indexes.js';
import { AppError } from '../utils/app-error.js';
import { catchAsync } from '../utils/catch-async.js';

let indexes: Promise<void> | null = null;

export const ensureDatabase = catchAsync(async (_req, _res, next) => {
  try {
    await connectDb();
  } catch (error) {
    console.error('MongoDB connection failed:', error);
    throw new AppError('Service unavailable', 503);
  }
  // An index that cannot be built (existing duplicate data) is reported, not
  // allowed to take every request down.
  indexes ??= ensureIndexes().catch((error: unknown) => {
    console.error('Index creation failed:', error);
  });
  await indexes;
  next();
});
