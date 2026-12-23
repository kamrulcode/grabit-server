// Whole-API sweep: every registered route against every account type, plus
// error handling, CORS, payment hardening and duplicate prevention. Run with:
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/api-security.test.ts
//
// The app is used the way a serverless host uses it: nothing calls connectDb()
// or creates indexes first. Only the SSLCommerz and Cloudinary network calls
// are stubbed.

import assert from 'node:assert/strict';
import { v2 as cloudinary } from 'cloudinary';
import { after, before, mock, test } from 'node:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import SSLCommerzPayment from 'sslcommerz-lts';

const base = process.env.TEST_MONGODB_URI;
if (!base) {
  throw new Error('Set TEST_MONGODB_URI to a local mongodb:// server');
}
const uri = (() => {
  const url = new URL(base);
  url.pathname = `/grabit_security_test_${process.pid}`;
  return url.toString();
})();

const ORIGIN = 'https://shop.example.com';

// --- Accounts ----------------------------------------------------------------
const account = (role: string, sellerStatus?: string, isBanned = false) => ({
  _id: new ObjectId(),
  name: `${sellerStatus ?? ''} ${role}`.trim(),
  email: `${new ObjectId().toHexString()}@example.com`,
  role,
  ...(sellerStatus ? { sellerStatus } : {}),
  isBanned,
});
const accounts = {
  buyer: account('user'),
  buyer2: account('user'),
  pending: account('seller', 'pending'),
  seller: account('seller', 'approved'),
  suspended: account('seller', 'suspended'),
  admin: account('admin'),
  banned: account('user', undefined, true),
};
type Who = keyof typeof accounts;
const tokens = {} as Record<Who, string>;
const idOf = (who: Who) => accounts[who]._id.toHexString();

// --- Gateway stub ------------------------------------------------------------
let validation: Record<string, unknown> = { status: 'INVALID' };
let validateCalls = 0;

// --- Harness -----------------------------------------------------------------
let db: Db;
let client: MongoClient;
let api: Server;
let auth: Server;
let origin: string;
let disconnect: () => Promise<void>;
let requestCounter = 0;

const listen = (server: Server) =>
  new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    );
  });

const categoryId = new ObjectId();
function listingDoc(sellerId: ObjectId, title: string, extra: object = {}) {
  const now = new Date();
  return {
    _id: new ObjectId(),
    title,
    description: 'A well kept second-hand item in good condition.',
    images: ['https://res.cloudinary.com/test-cloud/image/upload/v1/a.jpg'],
    price: 120_000,
    categoryId,
    condition: 'good',
    location: 'Dhaka',
    sellerId,
    status: 'approved',
    isFeatured: false,
    views: 0,
    isDeleted: false,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

before(async () => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'EdDSA' };
  auth = createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  const issuer = await listen(auth);

  Object.assign(process.env, {
    NODE_ENV: 'test',
    MONGODB_URI: uri,
    MONGODB_DB_NAME: new URL(uri).pathname.slice(1),
    BETTER_AUTH_URL: issuer,
    CLIENT_ORIGIN: `${ORIGIN}/`,
    TRUST_PROXY: '1',
    SSLCOMMERZ_STORE_ID: 'test-store',
    SSLCOMMERZ_STORE_PASSWORD: 'test-store-password',
    SSLCOMMERZ_IS_LIVE: 'false',
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: 'test-key',
    CLOUDINARY_API_SECRET: 'test-secret',
  });
  // Keep the developer’s real .env (live keys) out of this run.
  delete process.env.GEMINI_API_KEY;
  delete process.env.SMTP_HOST;
  process.env.DOTENV_CONFIG_PATH = 'tests/does-not-exist.env';

  mock.method(SSLCommerzPayment.prototype, 'init', (async (data: {
    tran_id: string;
  }) => ({
    GatewayPageURL: `https://sandbox.example/gw?tran=${data.tran_id}`,
  })) as never);
  mock.method(SSLCommerzPayment.prototype, 'validate', (async () => {
    validateCalls += 1;
    return validation;
  }) as never);

  mock.method(cloudinary.uploader, 'destroy', (async () => ({
    result: 'not found',
  })) as never);

  client = await new MongoClient(uri).connect();
  db = client.db();
  await db.collection('users').insertMany(Object.values(accounts));
  await db.collection('categories').insertOne({
    _id: categoryId,
    name: 'Electronics',
    slug: 'electronics',
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  for (const [name, user] of Object.entries(accounts)) {
    tokens[name as Who] = await new SignJWT({ id: user._id.toHexString() })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'test' })
      .setIssuer(issuer)
      .setAudience('grabit-api')
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  const { default: app } = await import('../src/app.js');
  disconnect = (await import('../src/config/db.js')).disconnectDb;
  api = createServer(app);
  origin = await listen(api);
});

after(async () => {
  api?.close();
  auth?.close();
  await db?.dropDatabase();
  await client?.close();
  await disconnect?.();
  mock.restoreAll();
});

interface CallOptions {
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
}

async function call(
  method: string,
  path: string,
  who?: Who,
  options: CallOptions = {},
) {
  requestCounter += 1;
  const headers: Record<string, string> = {
    // A distinct client per request keeps the per-IP limit out of the way.
    'X-Forwarded-For': `10.1.${Math.floor(requestCounter / 250)}.${requestCounter % 250}`,
    ...options.headers,
  };
  if (who) headers.Authorization = `Bearer ${tokens[who]}`;
  const init: RequestInit = { method, headers, redirect: 'manual' };
  if (options.body instanceof URLSearchParams) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = options.body;
  } else if (options.raw !== undefined) {
    headers['Content-Type'] ??= 'application/json';
    init.body = options.raw;
  } else if (method !== 'GET' && method !== 'DELETE') {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body ?? {});
  }
  const res = await fetch(origin + path, init);
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Non-JSON responses (204, PDF) are asserted by status.
  }
  return { status: res.status, json, data: json?.data, headers: res.headers };
}

// --- Route table ---------------------------------------------------------------
const ANY: Who[] = ['buyer', 'pending', 'seller', 'suspended', 'admin'];
const MEMBERS: Who[] = ['buyer', 'pending', 'seller', 'suspended'];
const SELLER: Who[] = ['seller'];
const ADMIN: Who[] = ['admin'];

// [method, path under /api/v1, allowed accounts — null means public]
const ROUTES: [string, string, Who[] | null][] = [
  ['GET', '/health', null],
  ['GET', '/analytics/buyer', MEMBERS],
  ['GET', '/analytics/seller', SELLER],
  ['GET', '/analytics/admin', ADMIN],
  ['GET', '/analytics/admin/trends', ADMIN],
  ['GET', '/analytics/admin/categories', ADMIN],
  ['GET', '/analytics/admin/revenue', ADMIN],
  ['GET', '/analytics/admin/seller-applications', ADMIN],
  ['GET', '/analytics/public', null],
  ['POST', '/ai/chat', null],
  ['GET', '/ai/health', ADMIN],
  ['GET', '/categories', null],
  ['GET', '/categories/admin/all', ADMIN],
  ['GET', '/categories/:id', null],
  ['POST', '/categories', ADMIN],
  ['PATCH', '/categories/:id', ADMIN],
  ['DELETE', '/categories/:id', ADMIN],
  ['GET', '/listings', null],
  ['GET', '/listings/locations', null],
  ['GET', '/listings/my', SELLER],
  ['GET', '/listings/my/counts', SELLER],
  ['GET', '/listings/admin/all', ADMIN],
  ['GET', '/listings/:id', null],
  ['POST', '/listings', SELLER],
  ['PATCH', '/listings/:id', SELLER],
  ['DELETE', '/listings/:id', ['seller', 'admin']],
  ['PATCH', '/listings/:id/approve', ADMIN],
  ['PATCH', '/listings/:id/reject', ADMIN],
  ['POST', '/listings/:id/promote', SELLER],
  ['PATCH', '/listings/:id/feature', ADMIN],
  ['POST', '/orders', MEMBERS],
  ['GET', '/orders/my', MEMBERS],
  ['GET', '/orders/seller', SELLER],
  ['GET', '/orders', ADMIN],
  ['GET', '/orders/:id', ANY],
  ['PATCH', '/orders/:id/ship', SELLER],
  ['PATCH', '/orders/:id/deliver', MEMBERS],
  ['PATCH', '/orders/:id/cancel', ANY],
  ['PATCH', '/orders/:id/refund', ADMIN],
  ['POST', '/payments/init', MEMBERS],
  ['POST', '/payments/success', null],
  ['POST', '/payments/fail', null],
  ['POST', '/payments/cancel', null],
  ['POST', '/payments/ipn', null],
  ['GET', '/payments', ADMIN],
  ['GET', '/payments/receipt/:id', ANY],
  ['GET', '/payments/receipt/:id/pdf', ANY],
  ['GET', '/payments/invoice/:id/pdf', ANY],
  ['POST', '/reviews', MEMBERS],
  ['GET', '/reviews/my', MEMBERS],
  ['GET', '/reviews/testimonials', null],
  ['GET', '/reviews/seller/:id', null],
  ['GET', '/reviews', ADMIN],
  ['PATCH', '/reviews/:id', MEMBERS],
  ['DELETE', '/reviews/:id', ANY],
  ['GET', '/conversations/unread-count', ANY],
  ['POST', '/conversations', MEMBERS],
  ['GET', '/conversations', MEMBERS],
  ['GET', '/conversations/:id', ANY],
  ['GET', '/conversations/:id/messages', ANY],
  ['POST', '/conversations/:id/messages', MEMBERS],
  ['PATCH', '/conversations/:id/read', MEMBERS],
  ['POST', '/conversations/:id/read', MEMBERS],
  ['GET', '/messages/unread-count', ANY],
  ['POST', '/messages', MEMBERS],
  ['GET', '/notifications', ANY],
  ['GET', '/notifications/unread-count', ANY],
  ['PATCH', '/notifications/read-all', ANY],
  ['PATCH', '/notifications/:id/read', ANY],
  ['POST', '/promotions', SELLER],
  ['GET', '/promotions/my', SELLER],
  ['GET', '/promotions/:id', ANY],
  ['GET', '/wishlist', MEMBERS],
  ['POST', '/wishlist/:id', MEMBERS],
  ['DELETE', '/wishlist/:id', MEMBERS],
  ['GET', '/wishlist/check/:id', MEMBERS],
  ['GET', '/seller-applications/me', MEMBERS],
  ['POST', '/seller-applications', MEMBERS],
  ['GET', '/seller-applications', ADMIN],
  ['GET', '/seller-applications/:id', ADMIN],
  ['PATCH', '/seller-applications/:id/approve', ADMIN],
  ['PATCH', '/seller-applications/:id/reject', ADMIN],
  ['GET', '/users/me', ANY],
  ['PATCH', '/users/me', ANY],
  ['GET', '/users', ADMIN],
  ['GET', '/users/:id', ADMIN],
  ['PATCH', '/users/:id/ban', ADMIN],
  ['PATCH', '/users/:id/unban', ADMIN],
  ['PATCH', '/users/:id/promote-to-seller', ADMIN],
  ['PATCH', '/users/:id/suspend', ADMIN],
  ['POST', '/uploads/avatar', ANY],
  ['POST', '/uploads/listing-images', SELLER],
  ['POST', '/uploads/document', MEMBERS],
  ['DELETE', '/uploads/:id', ANY],
];

function concrete(path: string, who: Who | undefined, id: string): string {
  // Uploads are addressed by public id; non-admins own only their folder.
  const value = path.startsWith('/uploads/')
    ? encodeURIComponent(`grabit/avatars/${idOf(who ?? 'buyer')}/x`)
    : id;
  return `/api/v1${path.replace(':id', value)}`;
}

// Statuses that legitimately mean "you got past authorization, but an
// integration is not configured in this test".
const UNCONFIGURED = ['/ai/chat', '/ai/health'];

function assertReached(
  result: { status: number; json: any },
  path: string,
  label: string,
) {
  assert.notEqual(result.status, 401, label);
  if (UNCONFIGURED.includes(path) && result.status === 503) return;
  assert.ok(result.status < 500, `${label} -> ${result.status}`);
}

test('the first request connects and builds the unique indexes', async () => {
  const health = await call('GET', '/health');
  assert.equal(health.status, 200, JSON.stringify(health.json));
  const orderIndexes = await db.collection('orders').indexes();
  assert.ok(
    orderIndexes.some((i) => i.name === 'one_pending_order_per_buyer_listing'),
  );
  const payments = await db.collection('payments').indexes();
  assert.ok(payments.some((i) => i.unique && 'transactionId' in i.key));
});

test('the route table covers every registered route', async () => {
  const { apiRouter } = await import('../src/routes/index.js');
  const count = (stack: any[]): number =>
    stack.reduce((total, layer) => {
      if (layer.route) return total + Object.keys(layer.route.methods).length;
      return total + (layer.handle?.stack ? count(layer.handle.stack) : 0);
    }, 0);
  assert.equal(ROUTES.length, count((apiRouter as any).stack));
});

test('protected routes reject missing and forged tokens with 401', async () => {
  for (const [method, path, allowed] of ROUTES) {
    if (!allowed) continue;
    const url = concrete(path, undefined, new ObjectId().toHexString());
    const anonymous = await call(method, url);
    assert.equal(anonymous.status, 401, `${method} ${path} anonymous`);
    const forged = await call(method, url, undefined, {
      headers: { Authorization: 'Bearer not.a.jwt' },
    });
    assert.equal(forged.status, 401, `${method} ${path} forged`);
  }
});

test('every route enforces its role and seller-status rules', async () => {
  for (const [method, path, allowed] of ROUTES) {
    if (!allowed) continue;
    for (const who of ANY) {
      const result = await call(
        method,
        concrete(path, who, new ObjectId().toHexString()),
        who,
      );
      const label = `${method} ${path} as ${who}`;
      if (allowed.includes(who)) {
        assertReached(result, path, label);
        assert.notEqual(result.status, 403, label);
      } else {
        assert.equal(result.status, 403, `${label} -> ${result.status}`);
      }
    }
  }
});

test('public routes answer anonymous and banned callers without 401', async () => {
  for (const [method, path, allowed] of ROUTES) {
    if (allowed) continue;
    const url = concrete(path, undefined, new ObjectId().toHexString());
    for (const who of [undefined, 'banned'] as const) {
      assertReached(await call(method, url, who), path, `${method} ${path}`);
    }
  }
});

test('a banned account is refused on every protected route', async () => {
  for (const [method, path, allowed] of ROUTES) {
    if (!allowed) continue;
    const result = await call(
      method,
      concrete(path, 'banned', new ObjectId().toHexString()),
      'banned',
    );
    assert.equal(result.status, 403, `${method} ${path}`);
  }
});

test('malformed input is a 4xx with the error envelope, never a 500', async () => {
  for (const [method, path, allowed] of ROUTES) {
    if (!path.includes(':id') || path.startsWith('/uploads/')) continue;
    const who = allowed?.[0];
    const result = await call(method, concrete(path, who, 'not-an-id'), who);
    assert.ok(
      result.status >= 200 && result.status < 500,
      `${method} ${path} -> ${result.status}`,
    );
  }

  const queries = [
    '/listings?page=abc',
    '/listings?page[$gt]=1',
    '/listings?search[$ne]=x&search[$ne]=y',
    '/listings?minPrice=1e999',
    '/listings?sort=__proto__',
    '/categories?limit=100000',
    '/reviews/testimonials?limit=-1',
  ];
  for (const path of queries) {
    const result = await call('GET', `/api/v1${path}`);
    assert.ok(result.status < 500, `${path} -> ${result.status}`);
  }

  const badJson = await call('POST', '/api/v1/orders', 'buyer', { raw: '{' });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.success, false);

  const huge = await call('POST', '/api/v1/orders', 'buyer', {
    raw: JSON.stringify({ x: 'a'.repeat(1_100_000) }),
  });
  assert.equal(huge.status, 413);
  assert.equal(huge.json.success, false);

  const badMultipart = await call('POST', '/api/v1/uploads/avatar', 'buyer', {
    raw: 'nonsense',
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  assert.equal(badMultipart.status, 400, JSON.stringify(badMultipart.json));

  const missing = await call('GET', '/api/v1/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.success, false);
});

test('CORS allows only the configured origin, but never blocks the gateway', async () => {
  const allowed = await call('GET', '/api/v1/listings', undefined, {
    headers: { Origin: ORIGIN },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), ORIGIN);

  const preflight = await call('OPTIONS', '/api/v1/orders', undefined, {
    headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'PATCH' },
  });
  assert.equal(preflight.status, 204);

  const other = await call('GET', '/api/v1/listings', undefined, {
    headers: { Origin: 'https://evil.example.com' },
  });
  assert.equal(other.status, 403);
  assert.equal(other.headers.get('access-control-allow-origin'), null);

  const callback = await call('POST', '/api/v1/payments/success', undefined, {
    body: new URLSearchParams(),
    headers: { Origin: 'https://sandbox.sslcommerz.com' },
  });
  assert.equal(callback.status, 400);
});

// --- Money, ownership and duplicates -------------------------------------------
const shippingAddress = {
  fullName: 'Bilal Buyer',
  phone: '+8801711000000',
  addressLine: 'House 12, Road 5, Dhanmondi',
  city: 'Dhaka',
  postcode: '1205',
};

async function newListing(title: string, extra: object = {}) {
  const doc = listingDoc(accounts.seller._id, title, extra);
  await db.collection('listings').insertOne(doc);
  return doc._id.toHexString();
}

async function newPaymentSession(title: string) {
  const listingId = await newListing(title);
  const order = await call('POST', '/api/v1/orders', 'buyer', {
    body: { listingId, shippingAddress },
  });
  assert.equal(order.status, 201, JSON.stringify(order.json));
  const session = await call('POST', '/api/v1/payments/init', 'buyer', {
    body: { orderId: order.data._id },
  });
  assert.equal(session.status, 200, JSON.stringify(session.json));
  return {
    listingId,
    orderId: order.data._id as string,
    tranId: session.data.transactionId as string,
  };
}

const success = (tranId: string, valId = 'VAL-1') =>
  call('POST', '/api/v1/payments/success', undefined, {
    body: new URLSearchParams({ tran_id: tranId, val_id: valId }),
  });

const paid = (tranId: string) => ({
  status: 'VALID',
  tran_id: tranId,
  amount: '1200.00',
  currency: 'BDT',
});

const orderState = async (orderId: string) =>
  db.collection('orders').findOne({ _id: new ObjectId(orderId) });

test('payment verification cannot be redirected or satisfied by a partial answer', async () => {
  const { orderId, tranId } = await newPaymentSession('Verification target');

  validation = paid(tranId);
  const before = validateCalls;
  const injected = await success(
    tranId,
    'X&store_id=attacker&store_passwd=attacker&format=json#',
  );
  assert.equal(injected.status, 400);
  assert.equal(validateCalls, before, 'the gateway must not be called');

  for (const partial of [
    { status: 'VALID' },
    { status: 'VALID', amount: '1200.00' },
    { status: 'VALID', tran_id: tranId },
  ]) {
    validation = partial;
    await success(tranId);
    assert.equal((await orderState(orderId))?.paymentStatus, 'failed');
    assert.equal((await orderState(orderId))?.status, 'pending');
  }

  const forgedFail = await call('POST', '/api/v1/payments/fail', undefined, {
    body: new URLSearchParams({
      tran_id: tranId,
      verify_sign: 'deadbeef',
      verify_key: 'tran_id',
    }),
  });
  assert.equal(forgedFail.status, 400);
});

test('concurrent gateway deliveries settle an order exactly once', async () => {
  const { orderId, tranId } = await newPaymentSession('Race target');
  validation = paid(tranId);
  const results = await Promise.all([success(tranId), success(tranId), success(tranId)]);
  assert.ok(results.every((r) => r.status < 500));
  assert.equal((await orderState(orderId))?.paymentStatus, 'paid');
  const payment = await db.collection('payments').findOne({ transactionId: tranId });
  assert.equal(payment?.status, 'paid');
  assert.equal(payment?.needsReconciliation, undefined);
  assert.equal(
    await db.collection('notifications').countDocuments({
      relatedId: new ObjectId(orderId),
      type: 'order_placed',
    }),
    1,
  );
});

test('money that cannot be settled is flagged for the admin', async () => {
  const { listingId, tranId } = await newPaymentSession('Already sold');
  await db
    .collection('listings')
    .updateOne({ _id: new ObjectId(listingId) }, { $set: { status: 'sold' } });
  validation = paid(tranId);
  assert.equal((await success(tranId)).status, 409);
  const ledger = await call('GET', `/api/v1/payments?search=${tranId}`, 'admin');
  assert.equal(ledger.data[0].needsReconciliation, true);
});

test('a promotion still activates when a fail arrives before the success', async () => {
  const listingId = await newListing('Promoted item');
  const promotion = await call('POST', `/api/v1/listings/${listingId}/promote`, 'seller', {
    body: { days: 7 },
  });
  assert.equal(promotion.status, 201, JSON.stringify(promotion.json));
  const tranId = promotion.data.transactionId as string;
  await call('POST', '/api/v1/payments/fail', undefined, {
    body: new URLSearchParams({ tran_id: tranId }),
  });
  validation = { status: 'VALID', tran_id: tranId, amount: '499.00', currency: 'BDT' };
  assert.equal((await success(tranId)).status, 200);
  const listing = await db.collection('listings').findOne({ _id: new ObjectId(listingId) });
  assert.equal(listing?.isFeatured, true);
});

test('a suspended seller cannot be bought from, and can be reinstated', async () => {
  const { orderId } = await newPaymentSession('Suspension target');
  const listingId = await newListing('Second item');
  assert.equal(
    (await call('PATCH', `/api/v1/users/${idOf('seller')}/suspend`, 'admin')).status,
    200,
  );
  const order = await call('POST', '/api/v1/orders', 'buyer2', {
    body: { listingId, shippingAddress },
  });
  assert.equal(order.status, 404);
  const pay = await call('POST', '/api/v1/payments/init', 'buyer', {
    body: { orderId },
  });
  assert.equal(pay.status, 409);

  const reinstated = await call(
    'PATCH',
    `/api/v1/users/${idOf('seller')}/promote-to-seller`,
    'admin',
  );
  assert.equal(reinstated.status, 200, JSON.stringify(reinstated.json));
  assert.equal(reinstated.data.sellerStatus, 'approved');
});

test('a buyer cannot reach another buyer’s order, payment or receipt', async () => {
  const { orderId } = await newPaymentSession('Private order');
  for (const [method, path, body] of [
    ['GET', `/orders/${orderId}`],
    ['PATCH', `/orders/${orderId}/cancel`],
    ['GET', `/payments/receipt/${orderId}`],
    ['POST', '/payments/init', { orderId }],
  ] as const) {
    const result = await call(method, `/api/v1${path}`, 'buyer2', { body });
    assert.equal(result.status, 403, `${method} ${path}`);
  }
});

test('concurrent repeats create one order, application, wishlist entry and conversation', async () => {
  const listingId = await newListing('Popular item');
  const three = <T>(make: () => Promise<T>) => Promise.all([make(), make(), make()]);

  await three(() =>
    call('POST', '/api/v1/orders', 'buyer2', { body: { listingId, shippingAddress } }),
  );
  assert.equal(
    await db.collection('orders').countDocuments({
      listingId: new ObjectId(listingId),
      buyerId: accounts.buyer2._id,
    }),
    1,
  );

  await three(() => call('POST', `/api/v1/wishlist/${listingId}`, 'buyer2'));
  const wishlist = await call('GET', '/api/v1/wishlist', 'buyer2');
  assert.equal(wishlist.data.length, 1);

  await three(() =>
    call('POST', '/api/v1/conversations', 'buyer2', { body: { listingId } }),
  );
  assert.equal(
    await db.collection('conversations').countDocuments({ buyerId: accounts.buyer2._id }),
    1,
  );

  const application = {
    businessName: 'Rahman Traders',
    businessDescription: 'General second-hand goods since 2019.',
    nidOrDocument:
      'https://res.cloudinary.com/test-cloud/image/private/s--abc--/v1/grabit/private/docs/nid.jpg',
  };
  await three(() =>
    call('POST', '/api/v1/seller-applications', 'buyer2', { body: application }),
  );
  assert.equal(
    await db.collection('sellerApplications').countDocuments({
      userId: accounts.buyer2._id,
      status: 'pending',
    }),
    1,
  );

  const mine = await call('GET', '/api/v1/seller-applications/me', 'buyer2');
  assert.equal(mine.data.nidOrDocument, undefined);
  const detail = await call('GET', `/api/v1/seller-applications/${mine.data._id}`, 'admin');
  const link = new URL(detail.data.nidOrDocument);
  assert.equal(link.hostname, 'api.cloudinary.com');
  assert.ok(link.searchParams.get('signature'));
  assert.ok(link.searchParams.get('expires_at'));
});

test('the avatar can be saved, and only from this site’s uploads', async () => {
  const image = 'https://res.cloudinary.com/test-cloud/image/upload/v1/a.jpg';
  const saved = await call('PATCH', '/api/v1/users/me', 'buyer', {
    body: { profileImage: image, role: 'admin' },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.data.profileImage, image);
  assert.equal(saved.data.role, 'user');

  const foreign = await call('PATCH', '/api/v1/users/me', 'buyer', {
    body: { profileImage: 'https://res.cloudinary.com/other/image/upload/v1/a.jpg' },
  });
  assert.equal(foreign.status, 422);
});

test('payment session creation is limited per account', async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 11; i += 1) {
    const result = await call('POST', '/api/v1/payments/init', 'pending', {
      body: { orderId: new ObjectId().toHexString() },
    });
    statuses.push(result.status);
  }
  assert.equal(statuses.at(-1), 429);
});
