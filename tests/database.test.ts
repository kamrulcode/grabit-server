// Regression tests for the serverless database lifecycle. The app is used as
// Vercel uses it: app.ts is imported and nothing calls connectDb() first.
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/database.test.ts
//
// The test creates its own database and drops it afterwards.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, mock, test } from 'node:test';
import { MongoClient, type Db } from 'mongodb';

const base = process.env.TEST_MONGODB_URI;
if (!base || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(base)) {
  throw new Error('Set TEST_MONGODB_URI to a local mongodb:// server');
}
const uri = (() => {
  const url = new URL(base);
  url.pathname = `/grabit_database_test_${process.pid}`;
  return url.toString();
})();

let client: MongoClient;
let db: Db;
let api: Server;
let apiUrl: string;
let database: typeof import('../src/config/db.js');

const realConnect = MongoClient.prototype.connect;

async function get(path: string) {
  const response = await fetch(`${apiUrl}${path}`);
  return { status: response.status, body: (await response.json()) as any };
}

const slugIndexIsUnique = async () =>
  (await db.collection('categories').indexes()).some(
    (index) => index.unique === true && 'slug' in index.key,
  );

before(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    MONGODB_URI: uri,
    MONGODB_DB_NAME: new URL(uri).pathname.slice(1),
  });
  client = await new MongoClient(uri).connect();
  db = client.db();
  // Duplicates make the first unique-index build fail.
  await db.collection('categories').insertMany([
    { name: 'Books', slug: 'books', isActive: true },
    { name: 'Books', slug: 'books', isActive: true },
  ]);

  const { default: app } = await import('../src/app.js');
  database = await import('../src/config/db.js');
  api = createServer(app);
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

after(async () => {
  mock.restoreAll();
  api?.close();
  await database?.disconnectDb();
  await db?.dropDatabase();
  await client?.close();
});

test('getDb and getClient refuse to run before a connection', () => {
  assert.throws(() => database.getDb(), /not connected/);
  assert.throws(() => database.getClient(), /not connected/);
});

test('a failed connection answers 503 and the next request retries', async () => {
  const logged = mock.method(console, 'error', () => {});
  const connect = mock.method(MongoClient.prototype, 'connect', async () => {
    throw new Error('simulated outage');
  });

  for (const path of ['/api/v1/categories', '/api/v1/listings', '/health']) {
    const { status, body } = await get(path);
    assert.equal(status, 503, path);
    assert.deepEqual(body, { success: false, message: 'Service unavailable' });
  }
  assert.equal(connect.mock.callCount(), 3, 'a failure must not be cached');
  assert.ok(
    logged.mock.calls.every((call) => !String(call.arguments[0]).includes(uri)),
    'the connection string must not be logged',
  );
  connect.mock.restore();
  logged.mock.restore();
});

test('a failed index build does not fail requests and is retried', async () => {
  const realSetTimeout = globalThis.setTimeout;
  let retry: (() => void) | undefined;
  const timers = mock.method(globalThis, 'setTimeout', ((
    handler: () => void,
    delay?: number,
  ) => {
    if (delay !== 60_000) return realSetTimeout(handler, delay);
    retry = handler;
    return realSetTimeout(() => {}, 0);
  }) as never);
  const logged = mock.method(console, 'error', () => {});

  assert.equal((await get('/api/v1/categories')).status, 200);
  assert.equal(await slugIndexIsUnique(), false);
  assert.ok(retry, 'a retry should be scheduled');

  const extra = await db.collection('categories').findOne({ slug: 'books' });
  await db.collection('categories').deleteOne({ _id: extra!._id });
  retry!();
  assert.equal((await get('/api/v1/categories')).status, 200);
  assert.equal(await slugIndexIsUnique(), true);

  timers.mock.restore();
  logged.mock.restore();
});

test('concurrent cold-start requests share one connection', async () => {
  await database.disconnectDb();
  await db.collection('categories').deleteMany({});
  const connect = mock.method(
    MongoClient.prototype,
    'connect',
    function (this: MongoClient) {
      return realConnect.call(this);
    },
  );

  const responses = await Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      get(i % 2 ? '/api/v1/categories' : '/api/v1/listings'),
    ),
  );

  for (const { status, body } of responses) {
    assert.equal(status, 200);
    assert.deepEqual(body.data, []);
    assert.equal(body.meta.total, 0);
  }
  assert.equal(connect.mock.callCount(), 1);

  // A warm instance reuses it.
  assert.equal((await get('/health')).status, 200);
  assert.equal(connect.mock.callCount(), 1);
  connect.mock.restore();
});
