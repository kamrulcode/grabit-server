// Runs a unit of work inside a MongoDB transaction (docs/03 §5.5, docs/08
// §4.5). Atlas replica sets support transactions; a standalone local mongod
// does not, so when the server reports that transactions are unavailable the
// same work is re-run sequentially without a session (compensating-write
// fallback) instead of failing the operation outright. Services must make
// every operation session-optional (`...(session ? { session } : {})`) and
// keep the work idempotent enough to survive being run twice after an abort.

import type { ClientSession } from 'mongodb';
import { getClient } from '../config/db.js';

type TransactionWork<T> = (session: ClientSession | undefined) => Promise<T>;

function isTransactionUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /transaction numbers are only allowed on a replica set|replica set.*transaction|transactions.*not supported|Transaction numbers/i.test(
    message,
  );
}

export async function runInTransaction<T>(work: TransactionWork<T>): Promise<T> {
  const session = getClient().startSession();
  try {
    let result: T | undefined;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result as T;
  } catch (error) {
    if (!isTransactionUnavailable(error)) {
      throw error;
    }
    console.warn(
      'MongoDB transactions unavailable on this deployment; ' +
        'running the operation without a transaction session.',
    );
    return work(undefined);
  } finally {
    await session.endSession();
  }
}
