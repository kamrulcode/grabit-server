// Integration tests for orders + SSLCommerz payments (docs/08 §7–§8,
// docs/11): order-first checkout with database-derived amounts, gateway
// session init, signature + validation-API verification, idempotent
// settlement (replays/IPN/concurrency), fail/cancel semantics, ship/
// deliver/cancel/refund lifecycle, ledger and receipts. Only the
// sslcommerz-lts client is stubbed; routes, JWT verification and MongoDB
// are real.
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/order-payment.test.ts
//
// Settlement uses multi-document transactions, so point this at a replica
// set (or Atlas). It creates its own database and drops it afterwards.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, mock, test } from 'node:test';
import SSLCommerzPayment from 'sslcommerz-lts';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ObjectId, type Db } from 'mongodb';

const base = process.env.TEST_MONGODB_URI;
if (!base || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(base)) {
  throw new Error('Set TEST_MONGODB_URI to a local mongodb:// server');
}
const [host, params] = base.split('?') as [string, string?];
const uri = `${host.replace(/\/+$/, '').replace(/(mongodb:\/\/[^/]+).*/, '$1')}/grabit_order_test_${process.pid}${params ? `?${params}` : ''}`;

const STORE_PASSWORD = 'test-store-pass';

const users = {
  admin: { _id: new ObjectId(), role: 'admin', name: 'Ada Admin', email: 'admin@example.test' },
  buyer: { _id: new ObjectId(), role: 'user', name: 'Bilal Buyer', email: 'buyer@example.test' },
  buyer2: { _id: new ObjectId(), role: 'user', name: 'Brinda Buyer', email: 'buyer2@example.test' },
  seller: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Sadia Seller', email: 'seller@example.test', businessName: 'Sadia Store' },
  otherSeller: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Other Seller', email: 'other@example.test' },
};
type Who = keyof typeof users;
const tokens = {} as Record<Who, string>;

const categoryId = new ObjectId();

interface ListingSeed {
  _id: ObjectId;
  title: string;
  price: number;
}
const listingSeeds: ListingSeed[] = [];
function seedListing(title: string, price: number, extra: Record<string, unknown> = {}) {
  const doc = {
    _id: new ObjectId(),
    title,
    description: `Description for ${title} in good condition`,
    images: ['https://res.cloudinary.com/x/image/upload/v1/a.jpg'],
    price,
    categoryId,
    condition: 'used',
    location: 'Dhaka',
    sellerId: users.seller._id,
    status: 'approved',
    isFeatured: false,
    views: 0,
    isDeleted: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  };
  listingSeeds.push({ _id: doc._id, title, price });
  return doc;
}
const seedFor = (title: string) => listingSeeds.find((l) => l.title === title);

let db: Db;
let api: Server;
let auth: Server;
let apiUrl: string;
let disconnect: () => Promise<void>;

// --- Gateway stub -----------------------------------------------------------
interface InitCall {
  tran_id: string;
  total_amount: number;
}
const initCalls: InitCall[] = [];
let validateImpl: (valId: string) => Record<string, unknown> = () => ({
  status: 'INVALID',
});
const refundCalls: Record<string, unknown>[] = [];
let includeBankTranId = true;

function validValidation(tranId: string, amountPoisha: number) {
  return {
    status: 'VALID',
    tran_id: tranId,
    amount: (amountPoisha / 100).toFixed(2),
    currency: 'BDT',
    ...(includeBankTranId ? { bank_tran_id: 'BANK-TRAN-123' } : {}),
  };
}

const listen = (server: Server) =>
  new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    );
  });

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
    SSLCOMMERZ_STORE_ID: 'test-store',
    SSLCOMMERZ_STORE_PASSWORD: STORE_PASSWORD,
    SSLCOMMERZ_IS_LIVE: 'false',
    PAYMENT_SUCCESS_URL: 'http://localhost:5000/api/v1/payments/success',
    PAYMENT_FAIL_URL: 'http://localhost:5000/api/v1/payments/fail',
    PAYMENT_CANCEL_URL: 'http://localhost:5000/api/v1/payments/cancel',
    PAYMENT_IPN_URL: 'http://localhost:5000/api/v1/payments/ipn',
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: 'test-key',
    CLOUDINARY_API_SECRET: 'test-secret',
  });

  mock.method(SSLCommerzPayment.prototype, 'init', (async (data: InitCall) => {
    initCalls.push({ tran_id: data.tran_id, total_amount: data.total_amount });
    return { GatewayPageURL: `https://sandbox.example/gw?tran=${data.tran_id}` };
  }) as never);
  mock.method(SSLCommerzPayment.prototype, 'validate', (async (data: { val_id: string }) =>
    validateImpl(data.val_id)) as never);
  mock.method(
    SSLCommerzPayment.prototype,
    'initiateRefund',
    (async (data: Record<string, unknown>) => {
      refundCalls.push(data);
      return { status: 'SUCCESS', refund_ref_id: 'REF-1' };
    }) as never,
  );

  const { default: app } = await import('../src/app.js');
  const dbModule = await import('../src/config/db.js');
  const { ensureOrderIndexes } = await import('../src/modules/orders/order.service.js');
  const { ensurePaymentIndexes } = await import('../src/modules/payments/payment.service.js');
  const { ensureCategoryIndexes } = await import('../src/modules/categories/category.service.js');
  const { ensureListingIndexes } = await import('../src/modules/listings/listing.service.js');

  db = await dbModule.connectDb();
  disconnect = dbModule.disconnectDb;
  await Promise.all([
    ensureCategoryIndexes(),
    ensureListingIndexes(),
    ensureOrderIndexes(),
    ensurePaymentIndexes(),
  ]);

  await db.collection('categories').insertOne({
    _id: categoryId,
    name: 'Electronics',
    slug: 'electronics',
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.collection('users').insertMany(
    Object.entries(users).map(([name, user]) => ({
      ...user,
      isBanned: false,
      phone: '+8801711000000',
    })),
  );
  await db.collection('listings').insertMany([
    seedListing('Walnut desk', 500_000),
    seedListing('iPhone 12', 2_850_000),
    seedListing('Desk lamp', 80_000),
    seedListing('Old chair', 120_000),
    seedListing('Bookshelf', 300_000),
    seedListing('Pending gadget', 999_900, { status: 'pending' }),
    seedListing('Sold gadget', 999_900, { status: 'sold' }),
  ]);

  for (const [name, user] of Object.entries(users)) {
    tokens[name as Who] = await new SignJWT({ id: user._id.toHexString() })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'test' })
      .setIssuer(issuer)
      .setAudience('grabit-api')
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  api = createServer(app);
  apiUrl = `${await listen(api)}/api/v1`;
});

after(async () => {
  api?.close();
  auth?.close();
  await db?.dropDatabase();
  await disconnect?.();
  mock.restoreAll();
});

// --- HTTP helpers ------------------------------------------------------------
async function call(
  method: string,
  path: string,
  who?: Who,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const allHeaders: Record<string, string> = { ...headers };
  if (who) allHeaders.Authorization = `Bearer ${tokens[who]}`;
  const init: RequestInit = { method, headers: allHeaders };
  if (body instanceof URLSearchParams) {
    allHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = body;
  } else if (body !== undefined) {
    allHeaders['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(apiUrl + path, init);
  const json: any = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, data: json?.data, meta: json?.meta, json, location: res.headers.get('location') };
}

const shippingAddress = {
  fullName: 'Bilal Buyer',
  phone: '+8801711000000',
  addressLine: 'House 12, Road 5, Dhanmondi',
  city: 'Dhaka',
  postcode: '1205',
  note: 'Call before delivery',
};

async function newOrder(title: string, who: Who = 'buyer', extra: Record<string, unknown> = {}) {
  const seed = seedFor(title) as ListingSeed;
  const res = await call('POST', '/orders', who, {
    listingId: seed._id.toHexString(),
    shippingAddress,
    ...extra,
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.data;
}

let freshCounter = 0;
// A brand-new listing + order, for scenarios that settle (and therefore
// sell) their listing — shared seeds would 409 once sold.
async function freshOrder(who: Who = 'buyer', price = 250_000) {
  const title = `Fresh item ${++freshCounter}`;
  const doc = seedListing(title, price);
  await db.collection('listings').insertOne(doc);
  const res = await call('POST', '/orders', who, {
    listingId: doc._id.toHexString(),
    shippingAddress,
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return { order: res.data, seed: { _id: doc._id, title, price } };
}

async function initPayment(orderId: string, who: Who = 'buyer', extra: Record<string, unknown> = {}) {
  const res = await call('POST', '/payments/init', who, { orderId, ...extra });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.data as { gatewayUrl: string; transactionId: string };
}

function callback(tranId: string, valId = 'VAL-1', extra: Record<string, string> = {}) {
  return new URLSearchParams({ tran_id: tranId, val_id: valId, ...extra });
}

// Signs the way the gateway does (SSLCommerz's own hash-verify routine).
function signCallback(fields: Record<string, string>): string {
  const md5 = (v: string) => createHash('md5').update(v).digest('hex');
  const signed: Record<string, string> = { ...fields, store_passwd: md5(STORE_PASSWORD) };
  return md5(
    Object.keys(signed)
      .sort()
      .map((key) => `${key}=${signed[key]}`)
      .join('&'),
  );
}

async function orderDoc(id: string) {
  return db.collection('orders').findOne({ _id: new ObjectId(id) });
}
async function paymentDocs(orderId: string) {
  return db.collection('payments').find({ orderId: new ObjectId(orderId) }).toArray();
}

// --- Tests -------------------------------------------------------------------
test('order creation derives amount/seller from the database and validates', async () => {
  const desk = seedFor('Walnut desk') as ListingSeed;
  const res = await call('POST', '/orders', 'buyer', {
    listingId: desk._id.toHexString(),
    shippingAddress,
    // Tampering attempts — every one must be ignored.
    amount: 1,
    buyerId: users.seller._id.toHexString(),
    sellerId: users.buyer._id.toHexString(),
    status: 'confirmed',
    paymentStatus: 'paid',
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.data.amount, 500_000, 'amount comes from listings.price');
  assert.equal(res.data.amountFormatted, '৳ 5,000');
  assert.deepEqual(
    [res.data.status, res.data.paymentStatus],
    ['pending', 'unpaid'],
  );
  assert.equal(res.data.buyerId, users.buyer._id.toHexString());
  assert.equal(res.data.sellerId, users.seller._id.toHexString());
  assert.deepEqual(res.data.listingSnapshot, {
    title: 'Walnut desk',
    image: 'https://res.cloudinary.com/x/image/upload/v1/a.jpg',
    price: 500_000,
    condition: 'used',
  });
  // The listing is NOT marked sold by checkout alone.
  const listing = await db.collection('listings').findOne({ _id: desk._id });
  assert.equal(listing?.status, 'approved');

  // Duplicate checkout returns the same pending order.
  const again = await newOrder('Walnut desk');
  assert.equal(again._id, res.data._id);

  // Concurrent duplicate checkouts still produce one order.
  const lamp = seedFor('Desk lamp') as ListingSeed;
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      call('POST', '/orders', 'buyer', {
        listingId: lamp._id.toHexString(),
        shippingAddress,
      }),
    ),
  );
  assert.ok(results.every((r) => r.status === 201));
  assert.equal(new Set(results.map((r) => r.data._id)).size, 1);

  // Guards.
  assert.equal(
    (await call('POST', '/orders', 'seller', { listingId: desk._id.toHexString(), shippingAddress })).status,
    403,
    'seller cannot buy own listing',
  );
  const pending = seedFor('Pending gadget') as ListingSeed;
  assert.equal(
    (await call('POST', '/orders', 'buyer', { listingId: pending._id.toHexString(), shippingAddress })).status,
    409,
  );
  const sold = seedFor('Sold gadget') as ListingSeed;
  const soldRes = await call('POST', '/orders', 'buyer', {
    listingId: sold._id.toHexString(),
    shippingAddress,
  });
  assert.equal(soldRes.status, 409);
  assert.match(soldRes.json.message, /sold/i);
  assert.equal(
    (await call('POST', '/orders', 'buyer', { listingId: new ObjectId().toHexString(), shippingAddress })).status,
    404,
  );
  assert.equal((await call('POST', '/orders', 'buyer', { listingId: 'nope', shippingAddress })).status, 422);
  assert.equal(
    (await call('POST', '/orders', 'buyer', {
      listingId: desk._id.toHexString(),
      shippingAddress: { ...shippingAddress, phone: '12345' },
    })).status,
    422,
    'invalid BD phone',
  );
  assert.equal(
    (await call('POST', '/orders', undefined, { listingId: desk._id.toHexString(), shippingAddress })).status,
    401,
  );
});

test('checking out again keeps the new address, and a changed price gets a new order', async () => {
  const { order, seed } = await freshOrder('buyer', 100_000);
  const checkout = (address: Record<string, string>) =>
    call('POST', '/orders', 'buyer', {
      listingId: seed._id.toHexString(),
      shippingAddress: address,
    });

  const corrected = await checkout({ ...shippingAddress, addressLine: '34 Corrected Road' });
  assert.equal(corrected.data._id, order._id, 'same order is reused');
  assert.equal(
    (await orderDoc(order._id))?.shippingAddress.addressLine,
    '34 Corrected Road',
  );

  await db.collection('listings').updateOne({ _id: seed._id }, { $set: { price: 120_000 } });
  const repriced = await checkout(shippingAddress);
  assert.notEqual(repriced.data._id, order._id);
  assert.equal(repriced.data.amount, 120_000);
  assert.equal((await orderDoc(order._id))?.status, 'cancelled');
});

test('payment init guards, transaction ids and DB-derived charge amount', async () => {
  const order = await newOrder('iPhone 12');
  const seed = seedFor('iPhone 12') as ListingSeed;

  assert.equal((await call('POST', '/payments/init', 'buyer2', { orderId: order._id })).status, 403);
  assert.equal((await call('POST', '/payments/init', 'buyer', { orderId: new ObjectId().toHexString() })).status, 404);
  assert.equal((await call('POST', '/payments/init', undefined, { orderId: order._id })).status, 401);

  initCalls.length = 0;
  const session = await initPayment(order._id, 'buyer', { amount: 1 });
  assert.match(session.transactionId, /^GRB-\d{8}-[0-9A-F]{8}$/);
  assert.ok(session.gatewayUrl.includes(session.transactionId));
  assert.equal(initCalls.length, 1);
  assert.equal(initCalls[0].tran_id, session.transactionId);
  assert.equal(initCalls[0].total_amount, seed.price / 100, 'gateway charge uses DB amount, not body amount');

  const rows = await paymentDocs(order._id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'pending');
  assert.equal(rows[0].amount, seed.price);
});

test('success callback settles only after validation; replay is a no-op', async () => {
  const order = await newOrder('Bookshelf');
  const seed = seedFor('Bookshelf') as ListingSeed;
  const { transactionId } = await initPayment(order._id);
  validateImpl = () => validValidation(transactionId, seed.price);

  const res = await call('POST', '/payments/success', undefined, callback(transactionId));
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(
    [res.data.paymentStatus, res.data.orderStatus],
    ['paid', 'confirmed'],
  );

  const storedOrder = await orderDoc(order._id);
  assert.deepEqual([storedOrder?.status, storedOrder?.paymentStatus], ['confirmed', 'paid']);
  assert.ok(storedOrder?.timeline.paidAt instanceof Date);
  const listing = await db.collection('listings').findOne({ _id: seed._id });
  assert.equal(listing?.status, 'sold');

  const paymentsAfter = await paymentDocs(order._id);
  assert.equal(paymentsAfter.filter((p) => p.status === 'paid').length, 1);
  assert.equal(paymentsAfter[0].bankTranId, 'BANK-TRAN-123');

  const notifications = await db
    .collection('notifications')
    .find({ relatedId: new ObjectId(order._id) })
    .toArray();
  assert.deepEqual(
    notifications.map((n) => n.type).sort(),
    ['order_placed', 'payment_success'],
  );

  // Replay (browser refresh / IPN duplicate): success, no second write.
  const replay = await call('POST', '/payments/success', undefined, callback(transactionId));
  assert.equal(replay.status, 200);
  assert.equal(replay.data.paymentStatus, 'paid');
  assert.equal((await paymentDocs(order._id)).length, paymentsAfter.length);
  assert.equal(
    (await db.collection('notifications').countDocuments({ relatedId: new ObjectId(order._id) })),
    2,
  );

  // A paid order cannot be re-initialised.
  assert.equal((await call('POST', '/payments/init', 'buyer', { orderId: order._id })).status, 409);

  // gatewayResponse is admin-only on the order detail.
  const sellerView = await call('GET', `/orders/${order._id}`, 'seller');
  assert.equal(sellerView.data.payment.gatewayResponse, undefined);
  const adminView = await call('GET', `/orders/${order._id}`, 'admin');
  assert.ok(adminView.data.payment.gatewayResponse?.status === 'VALID');
});

test('IPN settles without the browser callback; browser callback redirects', async () => {
  const order = await newOrder('Old chair');
  const seed = seedFor('Old chair') as ListingSeed;
  const { transactionId } = await initPayment(order._id);
  validateImpl = () => validValidation(transactionId, seed.price);

  const res = await call('POST', '/payments/ipn', undefined, callback(transactionId, 'VAL-IPN'));
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal((await orderDoc(order._id))?.paymentStatus, 'paid');

  // Browser-style callback (Accept: text/html) gets a 302 to the client page.
  const order2 = await newOrder('Desk lamp', 'buyer2');
  const seed2 = seedFor('Desk lamp') as ListingSeed;
  const session2 = await initPayment(order2._id, 'buyer2');
  validateImpl = () => validValidation(session2.transactionId, seed2.price);
  const browser = await fetch(`${apiUrl}/payments/success`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html',
    },
    body: callback(session2.transactionId, 'VAL-BROWSER'),
  });
  assert.equal(browser.status, 302);
  assert.match(browser.headers.get('location') ?? '', /\/payment\/success\?orderId=/);
  assert.equal((await orderDoc(order2._id))?.paymentStatus, 'paid');
});

test('failed validation and amount mismatch never mark paid; retry works', async () => {
  const order = await newOrder('Walnut desk', 'buyer2');
  const seed = seedFor('Walnut desk') as ListingSeed;
  const first = await initPayment(order._id, 'buyer2');

  validateImpl = () => ({ status: 'INVALID', tran_id: first.transactionId });
  const failedRes = await call('POST', '/payments/success', undefined, callback(first.transactionId));
  assert.equal(failedRes.status, 200);
  assert.equal(failedRes.data.paymentStatus, 'failed');
  let stored = await orderDoc(order._id);
  assert.deepEqual([stored?.status, stored?.paymentStatus], ['pending', 'failed']);

  // Retry on the same order with a fresh transaction.
  const second = await initPayment(order._id, 'buyer2');
  assert.notEqual(second.transactionId, first.transactionId);

  // Amount mismatch: gateway says a different amount was charged.
  validateImpl = () => validValidation(second.transactionId, seed.price - 100);
  const mismatch = await call('POST', '/payments/success', undefined, callback(second.transactionId));
  assert.equal(mismatch.status, 409);
  stored = await orderDoc(order._id);
  assert.equal(stored?.paymentStatus, 'failed');
  const listing = await db.collection('listings').findOne({ _id: seed._id });
  assert.equal(listing?.status, 'approved', 'mismatch must not sell the listing');

  // Third attempt with the correct amount settles.
  const third = await initPayment(order._id, 'buyer2');
  validateImpl = () => validValidation(third.transactionId, seed.price);
  const ok = await call('POST', '/payments/success', undefined, callback(third.transactionId));
  assert.equal(ok.status, 200);
  assert.equal((await orderDoc(order._id))?.paymentStatus, 'paid');
});

test('forged callbacks are rejected: unknown tran, bad signature, missing val_id', async () => {
  const { order, seed } = await freshOrder('buyer2', 120_000);
  const { transactionId } = await initPayment(order._id, 'buyer2');
  validateImpl = () => validValidation(transactionId, seed.price);

  assert.equal(
    (await call('POST', '/payments/success', undefined, callback('GRB-20260101-DEADBEEF'))).status,
    404,
  );

  const signedFields = { tran_id: transactionId, val_id: 'VAL-SIG', amount: '1200.00', status: 'SUCCESS' };
  const bad = await call(
    'POST',
    '/payments/success',
    undefined,
    callback(transactionId, 'VAL-SIG', {
      amount: '1200.00',
      status: 'SUCCESS',
      verify_key: Object.keys(signedFields).join(','),
      verify_sign: 'deadbeef',
    }),
  );
  assert.equal(bad.status, 400);
  assert.equal((await orderDoc(order._id))?.paymentStatus, 'unpaid', 'forged callback wrote nothing');

  assert.equal(
    (await call('POST', '/payments/success', undefined, new URLSearchParams({ tran_id: transactionId }))).status,
    400,
    'missing val_id cannot be verified',
  );

  const good = await call(
    'POST',
    '/payments/success',
    undefined,
    callback(transactionId, 'VAL-SIG', {
      amount: '1200.00',
      status: 'SUCCESS',
      verify_key: Object.keys(signedFields).join(','),
      verify_sign: signCallback(signedFields),
    }),
  );
  assert.equal(good.status, 200, JSON.stringify(good.json));
  assert.equal((await orderDoc(order._id))?.paymentStatus, 'paid');
});

test('fail and cancel callbacks: retryable failure, untouched cancel, no downgrade', async () => {
  const { order, seed } = await freshOrder('buyer2', 300_000);
  const first = await initPayment(order._id, 'buyer2');

  const cancelRes = await call('POST', '/payments/cancel', undefined, callback(first.transactionId));
  assert.equal(cancelRes.status, 200);
  let stored = await orderDoc(order._id);
  assert.deepEqual([stored?.status, stored?.paymentStatus], ['pending', 'unpaid']);
  assert.equal((await paymentDocs(order._id))[0].status, 'pending', 'cancel writes no failure');

  const failRes = await call('POST', '/payments/fail', undefined, callback(first.transactionId));
  assert.equal(failRes.status, 200);
  stored = await orderDoc(order._id);
  assert.deepEqual([stored?.status, stored?.paymentStatus], ['pending', 'failed']);

  // Out-of-order success for the same transaction still settles after a fail.
  validateImpl = () => validValidation(first.transactionId, seed.price);
  const lateSuccess = await call('POST', '/payments/success', undefined, callback(first.transactionId));
  assert.equal(lateSuccess.status, 200, JSON.stringify(lateSuccess.json));
  assert.equal((await orderDoc(order._id))?.paymentStatus, 'paid');

  // ...and a late fail must not downgrade the settled payment.
  const lateFail = await call('POST', '/payments/fail', undefined, callback(first.transactionId));
  assert.equal(lateFail.status, 200);
  assert.equal((await orderDoc(order._id))?.paymentStatus, 'paid');
});

test('concurrent settlement of two transactions settles exactly once', async () => {
  const { order: raceOrder, seed } = await freshOrder('buyer', 500_000);
  const a = await initPayment(raceOrder._id, 'buyer');
  const b = await initPayment(raceOrder._id, 'buyer');
  validateImpl = (valId) => {
    const tran = valId === 'VAL-A' ? a.transactionId : b.transactionId;
    return validValidation(tran, seed.price);
  };

  const results = await Promise.all([
    call('POST', '/payments/success', undefined, callback(a.transactionId, 'VAL-A')),
    call('POST', '/payments/success', undefined, callback(b.transactionId, 'VAL-B')),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const paidRows = (await paymentDocs(raceOrder._id)).filter((p) => p.status === 'paid');
  assert.equal(paidRows.length, 1, 'exactly one paid payment');
  assert.equal((await orderDoc(raceOrder._id))?.paymentStatus, 'paid');
});

test('ship/deliver/cancel lifecycle guards', async () => {
  const order = await newOrder('iPhone 12', 'buyer2');
  const seed = seedFor('iPhone 12') as ListingSeed;

  // Unpaid orders can never ship; only the seller ships.
  assert.equal((await call('PATCH', `/orders/${order._id}/ship`, 'seller', {})).status, 409);
  assert.equal((await call('PATCH', `/orders/${order._id}/ship`, 'buyer2', {})).status, 403);

  const { transactionId } = await initPayment(order._id, 'buyer2');
  validateImpl = () => validValidation(transactionId, seed.price);
  await call('POST', '/payments/success', undefined, callback(transactionId));

  assert.equal((await call('PATCH', `/orders/${order._id}/ship`, 'otherSeller', {})).status, 403);
  assert.equal((await call('PATCH', `/orders/${order._id}/deliver`, 'buyer2')).status, 409, 'not shipped yet');

  const shipped = await call('PATCH', `/orders/${order._id}/ship`, 'seller', { trackingNote: 'Pathao PT-1' });
  assert.equal(shipped.status, 200, JSON.stringify(shipped.json));
  assert.equal(shipped.data.status, 'shipped');
  assert.equal(shipped.data.trackingNote, 'Pathao PT-1');
  assert.ok(shipped.data.timeline.shippedAt);

  // Paid orders cannot be plain-cancelled by the buyer (403) or admin (409).
  assert.equal((await call('PATCH', `/orders/${order._id}/cancel`, 'buyer2', { reason: 'Changed mind' })).status, 403);
  assert.equal((await call('PATCH', `/orders/${order._id}/cancel`, 'admin', { reason: 'Changed mind' })).status, 409);

  const delivered = await call('PATCH', `/orders/${order._id}/deliver`, 'buyer2');
  assert.equal(delivered.status, 200);
  assert.equal(delivered.data.status, 'delivered');
  assert.equal(delivered.data.canReview, true);
  assert.equal((await call('PATCH', `/orders/${order._id}/deliver`, 'buyer2')).status, 409);

  const sellerView = await call('GET', `/orders/${order._id}`, 'seller');
  assert.equal(sellerView.data.canReview, false, 'seller cannot review own sale');

  // Buyer cancels an unpaid order; the cancelled order can no longer be paid.
  const { order: doomed } = await freshOrder('buyer');
  assert.equal((await call('PATCH', `/orders/${doomed._id}/cancel`, 'seller', { reason: 'Nope nope' })).status, 403, 'seller of the order cannot cancel');
  const cancelled = await call('PATCH', `/orders/${doomed._id}/cancel`, 'buyer', { reason: 'Changed my mind' });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal((await call('POST', '/payments/init', 'buyer', { orderId: doomed._id })).status, 409);
  assert.equal((await call('PATCH', `/orders/${doomed._id}/cancel`, 'buyer', {})).status, 409, 'already terminal');
});

test('admin refund: gateway call, ledger rows, listing released, exactly once', async () => {
  const { order, seed } = await freshOrder('buyer', 300_000);
  const { transactionId } = await initPayment(order._id);
  validateImpl = () => validValidation(transactionId, seed.price);
  await call('POST', '/payments/success', undefined, callback(transactionId));

  assert.equal((await call('PATCH', `/orders/${order._id}/refund`, 'buyer', { reason: 'Item not as described at all' })).status, 403);
  assert.equal((await call('PATCH', `/orders/${order._id}/refund`, 'admin', {})).status, 422);

  refundCalls.length = 0;
  const refunded = await call('PATCH', `/orders/${order._id}/refund`, 'admin', {
    reason: 'Item not as described; buyer returned it.',
  });
  assert.equal(refunded.status, 200, JSON.stringify(refunded.json));
  assert.deepEqual([refunded.data.status, refunded.data.paymentStatus], ['refunded', 'refunded']);
  assert.equal(refundCalls.length, 1);
  assert.equal(refundCalls[0].bank_tran_id, 'BANK-TRAN-123');
  assert.equal(refundCalls[0].refund_amount, seed.price / 100);

  const rows = await paymentDocs(order._id);
  assert.equal(rows.find((p) => p.type === 'payment')?.status, 'refunded');
  const refundRow = rows.find((p) => p.type === 'refund');
  assert.ok(refundRow, 'append-only refund ledger row');
  assert.equal(refundRow.status, 'refunded');
  assert.equal(refundRow.amount, seed.price);

  const listing = await db.collection('listings').findOne({ _id: seed._id });
  assert.equal(listing?.status, 'approved', 'listing released for resale');

  assert.equal(
    (await call('PATCH', `/orders/${order._id}/refund`, 'admin', { reason: 'Item not as described; buyer returned it.' })).status,
    409,
    'second refund rejected',
  );

  const { order: unpaid } = await freshOrder('buyer');
  assert.equal(
    (await call('PATCH', `/orders/${unpaid._id}/refund`, 'admin', { reason: 'Item not as described; buyer returned it.' })).status,
    409,
    'unpaid order cannot be refunded',
  );
});

test('receipt, ledger, list scoping and access control', async () => {
  const { order, seed } = await freshOrder('buyer', 80_000);
  assert.equal((await call('GET', `/payments/receipt/${order._id}`, 'buyer')).status, 409, 'unpaid receipt');
  const { transactionId } = await initPayment(order._id);
  validateImpl = () => validValidation(transactionId, seed.price);
  await call('POST', '/payments/success', undefined, callback(transactionId));

  const receipt = await call('GET', `/payments/receipt/${order._id}`, 'buyer');
  assert.equal(receipt.status, 200, JSON.stringify(receipt.json));
  assert.equal(receipt.data.transactionId, transactionId);
  assert.equal(receipt.data.amount, seed.price);
  assert.equal(receipt.data.listingTitle, seed.title);
  assert.equal(receipt.data.buyerName, 'Bilal Buyer');
  assert.equal(receipt.data.sellerName, 'Sadia Store');
  assert.ok(receipt.data.paidAt);
  assert.equal((await call('GET', `/payments/receipt/${order._id}`, 'seller')).status, 403);
  assert.equal((await call('GET', `/payments/receipt/${order._id}`, 'admin')).status, 200);

  // Order detail: stranger gets 403, missing order 404.
  assert.equal((await call('GET', `/orders/${order._id}`, 'otherSeller')).status, 403);
  assert.equal((await call('GET', `/orders/${new ObjectId().toHexString()}`, 'buyer')).status, 404);

  // My orders are token-scoped.
  const mine = await call('GET', '/orders/my?limit=100', 'buyer');
  assert.ok(mine.data.every((o: any) => o.buyerId === users.buyer._id.toHexString()));
  assert.ok(mine.data.some((o: any) => o._id === order._id));

  // Seller orders carry the revenue summary.
  const sellerOrders = await call('GET', '/orders/seller?limit=100', 'seller');
  assert.equal(sellerOrders.status, 200, JSON.stringify(sellerOrders.json));
  assert.ok(sellerOrders.data.every((o: any) => o.sellerId === users.seller._id.toHexString()));
  assert.equal(typeof sellerOrders.json.summary.totalRevenue, 'number');
  assert.ok(sellerOrders.json.summary.pendingShipments >= 0);

  // Admin ledger: no gatewayResponse in the list, summary present.
  const ledger = await call('GET', '/payments?status=paid&limit=100', 'admin');
  assert.equal(ledger.status, 200, JSON.stringify(ledger.json));
  assert.ok(ledger.data.every((p: any) => p.gatewayResponse === undefined && p.status === 'paid'));
  assert.ok(ledger.data.some((p: any) => p.transactionId === transactionId));
  assert.equal(ledger.data.find((p: any) => p.transactionId === transactionId)?.buyer.name, 'Bilal Buyer');
  assert.equal(typeof ledger.json.summary.totalPaid, 'number');
  assert.equal(ledger.json.summary.netRevenue, ledger.json.summary.totalPaid - ledger.json.summary.totalRefunded);
  assert.equal((await call('GET', '/payments', 'buyer')).status, 403);

  // Admin orders search by buyer name.
  const adminSearch = await call('GET', '/orders?search=Brinda&limit=100', 'admin');
  assert.equal(adminSearch.status, 200);
  assert.ok(adminSearch.data.length >= 1);
  assert.ok(adminSearch.data.every((o: any) => o.buyerId === users.buyer2._id.toHexString()));
  assert.ok(adminSearch.json.summary.countByStatus);
});
