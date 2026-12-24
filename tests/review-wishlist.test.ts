// Integration tests for reviews + wishlist (docs/08 §9–§10): reviews only
// for delivered orders, exactly one per order (unique index), derived
// fields from the order, seller rating cache recomputation, testimonials,
// edit window, admin moderation — and token-scoped wishlists with
// price-drop notification generation on listing price decreases.
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/review-wishlist.test.ts
//
// Listing price edits use transactions, so point this at a replica set.
// The suite creates its own database and drops it afterwards.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ObjectId, type Db } from 'mongodb';

const base = process.env.TEST_MONGODB_URI;
if (!base || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(base)) {
  throw new Error('Set TEST_MONGODB_URI to a local mongodb:// server');
}
const [host, params] = base.split('?') as [string, string?];
const uri = `${host.replace(/\/+$/, '').replace(/(mongodb:\/\/[^/]+).*/, '$1')}/grabit_review_test_${process.pid}${params ? `?${params}` : ''}`;

const users = {
  admin: { _id: new ObjectId(), role: 'admin', name: 'Ada Admin', email: 'admin@example.test' },
  buyer: { _id: new ObjectId(), role: 'user', name: 'Bilal Buyer', email: 'buyer@example.test', wishlist: [] as ObjectId[] },
  buyer2: { _id: new ObjectId(), role: 'user', name: 'Brinda Buyer', email: 'buyer2@example.test', wishlist: [] as ObjectId[] },
  seller: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Sadia Seller', email: 'seller@example.test', businessName: 'Sadia Store' },
  otherSeller: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Other Seller', email: 'other@example.test' },
};
type Who = keyof typeof users;
const tokens = {} as Record<Who, string>;

const categoryId = new ObjectId();
let db: Db;
let api: Server;
let auth: Server;
let apiUrl: string;
let disconnect: () => Promise<void>;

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
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: 'test-key',
    CLOUDINARY_API_SECRET: 'test-secret',
  });

  const { default: app } = await import('../src/app.js');
  const dbModule = await import('../src/config/db.js');
  const { ensureCategoryIndexes } = await import('../src/modules/categories/category.service.js');
  const { ensureListingIndexes } = await import('../src/modules/listings/listing.service.js');
  const { ensureReviewIndexes } = await import('../src/modules/reviews/review.service.js');

  db = await dbModule.connectDb();
  disconnect = dbModule.disconnectDb;
  await Promise.all([ensureCategoryIndexes(), ensureListingIndexes(), ensureReviewIndexes()]);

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
      ratingAvg: 0,
      ratingCount: 0,
    })),
  );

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
});

// --- Seed helpers -------------------------------------------------------------
let seq = 0;
async function makeListing(extra: Record<string, unknown> = {}) {
  const doc = {
    _id: new ObjectId(),
    title: `Item ${++seq}`,
    description: 'A perfectly good used item for sale',
    images: ['https://res.cloudinary.com/x/image/upload/v1/a.jpg'],
    price: 500_000,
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
  await db.collection('listings').insertOne(doc);
  return doc;
}

async function makeOrder(
  buyerId: ObjectId,
  listingId: ObjectId,
  status: string,
  paymentStatus = 'paid',
) {
  const listing = await db.collection('listings').findOne({ _id: listingId });
  const doc = {
    _id: new ObjectId(),
    buyerId,
    sellerId: users.seller._id,
    listingId,
    amount: listing?.price ?? 500_000,
    status,
    paymentStatus,
    shippingAddress: {
      fullName: 'Buyer',
      phone: '+8801711000000',
      addressLine: 'House 1, Road 1',
      city: 'Dhaka',
      postcode: '1205',
    },
    listingSnapshot: {
      title: listing?.title ?? 'Item',
      price: listing?.price ?? 500_000,
      condition: 'used',
    },
    timeline: { placedAt: new Date() },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await db.collection('orders').insertOne(doc);
  return doc;
}

async function call(method: string, path: string, who?: Who, body?: unknown) {
  const headers: Record<string, string> = {};
  if (who) headers.Authorization = `Bearer ${tokens[who]}`;
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(apiUrl + path, init);
  const json: any = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, data: json?.data, meta: json?.meta, json };
}

const reviewBody = (orderId: string, extra: Record<string, unknown> = {}) => ({
  orderId,
  rating: 5,
  comment: 'Exactly as described, shipped the same day. Great seller!',
  ...extra,
});

// --- Reviews ------------------------------------------------------------------
test('review guards: delivered + buyer + one-per-order + derived fields', async () => {
  const listing = await makeListing();
  const delivered = await makeOrder(users.buyer._id, listing._id, 'delivered');
  const shipped = await makeOrder(users.buyer._id, listing._id, 'shipped');

  assert.equal((await call('POST', '/reviews', 'buyer', reviewBody(shipped._id.toHexString()))).status, 409, 'not delivered');
  assert.equal((await call('POST', '/reviews', 'buyer2', reviewBody(delivered._id.toHexString()))).status, 403, 'not the buyer');
  assert.equal((await call('POST', '/reviews', 'seller', reviewBody(delivered._id.toHexString()))).status, 403, 'seller cannot review own sale');
  assert.equal((await call('POST', '/reviews', undefined, reviewBody(delivered._id.toHexString()))).status, 401);
  assert.equal((await call('POST', '/reviews', 'buyer', reviewBody(new ObjectId().toHexString()))).status, 404);
  assert.equal((await call('POST', '/reviews', 'buyer', reviewBody(delivered._id.toHexString(), { rating: 6 }))).status, 422);
  assert.equal((await call('POST', '/reviews', 'buyer', reviewBody(delivered._id.toHexString(), { rating: 3.5 }))).status, 422);
  assert.equal((await call('POST', '/reviews', 'buyer', reviewBody(delivered._id.toHexString(), { comment: 'short' }))).status, 422);

  const created = await call('POST', '/reviews', 'buyer', reviewBody(delivered._id.toHexString(), {
    // Tampering attempts — must be stripped/ignored.
    sellerId: users.buyer._id.toHexString(),
    reviewerId: users.seller._id.toHexString(),
    listingId: new ObjectId().toHexString(),
  }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.data.rating, 5);
  assert.equal(created.data.sellerId, users.seller._id.toHexString(), 'sellerId derived from order');
  assert.equal(created.data.reviewerId, users.buyer._id.toHexString(), 'reviewerId from token/order');
  assert.equal(created.data.listingId, listing._id.toHexString(), 'listingId derived from order');

  assert.equal(
    (await call('POST', '/reviews', 'buyer', reviewBody(delivered._id.toHexString()))).status,
    409,
    'second review for same order',
  );

  // Concurrent submits: exactly one wins.
  const raceOrder = await makeOrder(users.buyer._id, listing._id, 'delivered');
  const results = await Promise.all(
    Array.from({ length: 4 }, () => call('POST', '/reviews', 'buyer', reviewBody(raceOrder._id.toHexString()))),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409]);
});

test('seller rating cache recomputes on create/edit/delete; edit window enforced', async () => {
  const listing = await makeListing();
  const order = await makeOrder(users.buyer._id, listing._id, 'delivered');
  const created = await call('POST', '/reviews', 'buyer', reviewBody(order._id.toHexString()));
  const reviewId = created.data._id;

  const sellerDoc = async () =>
    db.collection('users').findOne({ _id: users.seller._id });
  // Note: earlier tests already reviewed this seller; assert relative moves
  // by checking the cache matches a fresh aggregation instead.
  const reviews = await db.collection('reviews').find({ sellerId: users.seller._id }).toArray();
  const expectedCount = reviews.length;
  const expectedAvg = Math.round((reviews.reduce((s, r) => s + r.rating, 0) / expectedCount) * 10) / 10;
  assert.equal((await sellerDoc())?.ratingCount, expectedCount);
  assert.equal((await sellerDoc())?.ratingAvg, expectedAvg);

  assert.equal((await call('PATCH', `/reviews/${reviewId}`, 'buyer2', { rating: 1 })).status, 403, 'not author');
  const edited = await call('PATCH', `/reviews/${reviewId}`, 'buyer', { rating: 4, comment: 'Updated: good item overall, fast delivery.' });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.data.rating, 4);

  // Backdate the review beyond the 24h window: edits are refused.
  await db.collection('reviews').updateOne(
    { _id: new ObjectId(reviewId) },
    { $set: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } },
  );
  assert.equal((await call('PATCH', `/reviews/${reviewId}`, 'buyer', { rating: 2 })).status, 403);

  // Author deletes; the order becomes reviewable again and the cache drops.
  assert.equal((await call('DELETE', `/reviews/${reviewId}`, 'buyer2')).status, 403);
  assert.equal((await call('DELETE', `/reviews/${reviewId}`, 'buyer')).status, 200);
  assert.equal((await call('DELETE', `/reviews/${reviewId}`, 'buyer')).status, 404);
  const again = await call('POST', '/reviews', 'buyer', reviewBody(order._id.toHexString(), { rating: 3 }));
  assert.equal(again.status, 201, 'order freed after hard delete');
});

test('seller reviews summary, my reviews, testimonials and admin list', async () => {
  const listing = await makeListing();
  const o1 = await makeOrder(users.buyer._id, listing._id, 'delivered');
  const o2 = await makeOrder(users.buyer2._id, listing._id, 'delivered');
  const o3 = await makeOrder(users.buyer._id, listing._id, 'delivered');
  await call('POST', '/reviews', 'buyer', reviewBody(o1._id.toHexString(), { rating: 5 }));
  await call('POST', '/reviews', 'buyer2', reviewBody(o2._id.toHexString(), { rating: 4, comment: 'Good item and honest seller, would buy again soon.' }));
  await call('POST', '/reviews', 'buyer', reviewBody(o3._id.toHexString(), { rating: 2, comment: 'Item was below expectations for the price paid.' }));

  const bySeller = await call('GET', `/reviews/seller/${users.seller._id.toHexString()}?limit=100`);
  assert.equal(bySeller.status, 200, JSON.stringify(bySeller.json));
  assert.ok(bySeller.data.every((r: any) => r.sellerId === users.seller._id.toHexString()));
  assert.ok(bySeller.data.every((r: any) => r.reviewer && r.reviewer.name && r.reviewer.email === undefined), 'no reviewer email');
  const summary = bySeller.json.summary;
  assert.equal(typeof summary.average, 'number');
  assert.equal(summary.count, bySeller.meta.total);
  const distSum = Object.values(summary.distribution).reduce((s: number, n: any) => s + n, 0);
  assert.equal(distSum, summary.count);
  assert.ok(summary.distribution['5'] >= 1 && summary.distribution['2'] >= 1);

  // Newest first.
  const createdAts = bySeller.data.map((r: any) => new Date(r.createdAt).getTime());
  assert.deepEqual(createdAts, [...createdAts].sort((a, b) => b - a));

  const mine = await call('GET', '/reviews/my?limit=100', 'buyer');
  assert.equal(mine.status, 200);
  assert.ok(mine.data.every((r: any) => r.reviewerId === users.buyer._id.toHexString()));
  assert.ok(mine.data.every((r: any) => r.listing?.title), 'listing populated');
  assert.equal((await call('GET', '/reviews/my', 'buyer2')).status, 200);
  assert.equal((await call('GET', '/reviews/my')).status, 401);

  const testimonials = await call('GET', '/reviews/testimonials?limit=100');
  assert.equal(testimonials.status, 200);
  assert.ok(testimonials.data.length >= 2);
  assert.ok(testimonials.data.every((r: any) => r.rating >= 4 && r.comment.length >= 10));
  assert.ok(testimonials.data.every((r: any) => r.seller?.name));

  const adminAll = await call('GET', '/reviews?rating=2&limit=100', 'admin');
  assert.equal(adminAll.status, 200);
  assert.ok(adminAll.data.length >= 1);
  assert.ok(adminAll.data.every((r: any) => r.rating === 2 && r.order?._id));
  assert.equal((await call('GET', '/reviews?limit=100', 'buyer')).status, 403);

  const adminSearch = await call('GET', '/reviews?search=Brinda&limit=100', 'admin');
  assert.ok(adminSearch.data.length >= 1);
  assert.ok(adminSearch.data.every((r: any) => r.reviewerId === users.buyer2._id.toHexString()));

  // Admin removal notifies the author and frees the order.
  const target = adminSearch.data[0];
  assert.equal((await call('DELETE', `/reviews/${target._id}`, 'admin')).status, 200);
  const notified = await db.collection('notifications').findOne({
    recipientId: users.buyer2._id,
    type: 'review_removed',
  });
  assert.ok(notified, 'author notified of admin removal');
});

// --- Wishlist -----------------------------------------------------------------
test('wishlist is token-scoped, idempotent, and filters/populates correctly', async () => {
  const listing = await makeListing();
  const soldListing = await makeListing({ status: 'sold' });
  const deletedListing = await makeListing({ isDeleted: true });

  assert.equal((await call('GET', '/wishlist')).status, 401, 'guest');
  assert.equal((await call('POST', `/wishlist/${listing._id.toHexString()}`)).status, 401, 'guest save');

  const saved = await call('POST', `/wishlist/${listing._id.toHexString()}`, 'buyer');
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.data._id, listing._id.toHexString());
  assert.equal(saved.data.isSaved, true);

  // Saving twice is a no-op, not a duplicate.
  await call('POST', `/wishlist/${listing._id.toHexString()}`, 'buyer');
  let buyerDoc = await db.collection('users').findOne({ _id: users.buyer._id });
  assert.equal((buyerDoc?.wishlist ?? []).filter((id: any) => id.toHexString() === listing._id.toHexString()).length, 1);

  // Check endpoint reflects only the caller's own list.
  assert.equal((await call('GET', `/wishlist/check/${listing._id.toHexString()}`, 'buyer')).data.isSaved, true);
  assert.equal((await call('GET', `/wishlist/check/${listing._id.toHexString()}`, 'buyer2')).data.isSaved, false);
  assert.equal((await call('GET', `/wishlist/check/${listing._id.toHexString()}`)).status, 401);

  // buyer2's list is independent.
  assert.deepEqual((await call('GET', '/wishlist', 'buyer2')).data, []);

  // Sold items stay listed but flagged unavailable; deleted items vanish.
  await call('POST', `/wishlist/${soldListing._id.toHexString()}`, 'buyer');
  await db.collection('users').updateOne(
    { _id: users.buyer._id },
    { $addToSet: { wishlist: deletedListing._id } },
  );
  const list = await call('GET', '/wishlist', 'buyer');
  assert.equal(list.status, 200);
  const ids = list.data.map((l: any) => l._id);
  assert.ok(ids.includes(listing._id.toHexString()));
  assert.ok(ids.includes(soldListing._id.toHexString()), 'sold item still listed');
  assert.ok(!ids.includes(deletedListing._id.toHexString()), 'soft-deleted filtered out');
  const soldEntry = list.data.find((l: any) => l._id === soldListing._id.toHexString());
  assert.equal(soldEntry.isAvailable, false);
  const availEntry = list.data.find((l: any) => l._id === listing._id.toHexString());
  assert.equal(availEntry.isAvailable, true);
  assert.equal(availEntry.category?.name, 'Electronics');
  assert.equal(availEntry.priceFormatted, '৳ 5,000');

  // Errors: unknown/deleted listing cannot be saved; bad id is 422.
  assert.equal((await call('POST', `/wishlist/${new ObjectId().toHexString()}`, 'buyer')).status, 404);
  assert.equal((await call('POST', `/wishlist/${deletedListing._id.toHexString()}`, 'buyer')).status, 404);
  assert.equal((await call('POST', '/wishlist/not-an-id', 'buyer')).status, 422);

  // Remove is idempotent and scoped.
  assert.equal((await call('DELETE', `/wishlist/${listing._id.toHexString()}`, 'buyer')).status, 200);
  assert.equal((await call('GET', `/wishlist/check/${listing._id.toHexString()}`, 'buyer')).data.isSaved, false);
  assert.equal((await call('DELETE', `/wishlist/${listing._id.toHexString()}`, 'buyer')).status, 200, 'second remove is a no-op');
  buyerDoc = await db.collection('users').findOne({ _id: users.buyer._id });
  assert.ok(!(buyerDoc?.wishlist ?? []).some((id: any) => id.toHexString() === listing._id.toHexString()));
});

test('price drops notify wishlist owners (and only them), increases do not', async () => {
  const listing = await makeListing({ price: 1_000_000 });
  await call('POST', `/wishlist/${listing._id.toHexString()}`, 'buyer');
  await call('POST', `/wishlist/${listing._id.toHexString()}`, 'buyer2');
  // The seller saved their own listing too — they must not be notified.
  await db.collection('users').updateOne(
    { _id: users.seller._id },
    { $set: { wishlist: [listing._id] } },
  );

  const drop = await call('PATCH', `/listings/${listing._id.toHexString()}`, 'seller', { price: 8000 });
  assert.equal(drop.status, 200, JSON.stringify(drop.json));

  const drops = await db
    .collection('notifications')
    .find({ type: 'price_drop', relatedId: listing._id })
    .toArray();
  const recipientIds = drops.map((n) => n.recipientId.toHexString()).sort();
  assert.deepEqual(recipientIds, [users.buyer._id.toHexString(), users.buyer2._id.toHexString()].sort());
  assert.match(drops[0].message, /৳ 10,000/);
  assert.match(drops[0].message, /৳ 8,000/);
  assert.equal(drops[0].link, `/listings/${listing._id.toHexString()}`);
  assert.equal(drops[0].isRead, false);

  // Price increase after re-approval cycle: no notification. (The edit
  // above sent the listing back to pending; approve it, then raise.)
  await call('PATCH', `/listings/${listing._id.toHexString()}/approve`, 'admin');
  const before = await db.collection('notifications').countDocuments({ type: 'price_drop', relatedId: listing._id });
  const raise = await call('PATCH', `/listings/${listing._id.toHexString()}`, 'seller', { price: 9000 });
  assert.equal(raise.status, 200, JSON.stringify(raise.json));
  assert.equal(
    await db.collection('notifications').countDocuments({ type: 'price_drop', relatedId: listing._id }),
    before,
    'increases do not notify',
  );

  // Same-price resend (edit forms resubmit every field) does not notify either.
  await call('PATCH', `/listings/${listing._id.toHexString()}/approve`, 'admin');
  await call('PATCH', `/listings/${listing._id.toHexString()}`, 'seller', { price: 9000, title: 'Item renamed slightly' });
  assert.equal(
    await db.collection('notifications').countDocuments({ type: 'price_drop', relatedId: listing._id }),
    before,
  );
});
