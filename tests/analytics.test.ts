// Integration tests for dashboard analytics (docs/08 §12, docs/13):
// buyer/seller/admin aggregations over users, listings, orders, payments,
// reviews, categories and sellerApplications — revenue, status buckets,
// monthly trends (gap-filled), popular categories, application approval
// statistics and public counters. All figures must come from MongoDB
// aggregation pipelines on the server.
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/analytics.test.ts
//
// Data is seeded directly across collections with known totals; the suite
// creates its own database and drops it afterwards.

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
const uri = `${host.replace(/\/+$/, '').replace(/(mongodb:\/\/[^/]+).*/, '$1')}/grabit_analytics_test_${process.pid}${params ? `?${params}` : ''}`;

const now = new Date();
const monthAgo = (months: number, day = 15) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, day, 12));
const monthKey = (d: Date) =>
  `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

const seller = { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Sadia Seller', email: 'seller@example.test', businessName: 'Sadia Store' };
const seller2 = { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Second Seller', email: 'seller2@example.test' };
const pendingSeller = { _id: new ObjectId(), role: 'seller', sellerStatus: 'pending', name: 'Pending Seller', email: 'pending@example.test' };
const rejectedSeller = { _id: new ObjectId(), role: 'seller', sellerStatus: 'rejected', name: 'Rejected Seller', email: 'rejected@example.test' };
const buyer = { _id: new ObjectId(), role: 'user', name: 'Bilal Buyer', email: 'buyer@example.test' };
const buyer2 = { _id: new ObjectId(), role: 'user', name: 'Brinda Buyer', email: 'buyer2@example.test' };
const bannedUser = { _id: new ObjectId(), role: 'user', name: 'Banned User', email: 'banned@example.test', isBanned: true };
const admin = { _id: new ObjectId(), role: 'admin', name: 'Ada Admin', email: 'admin@example.test' };

const users = {
  admin: admin as any,
  buyer: buyer as any,
  buyer2: buyer2 as any,
  seller: seller as any,
  seller2: seller2 as any,
  pendingSeller: pendingSeller as any,
};
type Who = keyof typeof users;
const tokens = {} as Record<Who, string>;

const electronicsId = new ObjectId();
const furnitureId = new ObjectId();
const emptyCategoryId = new ObjectId();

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

function listingDoc(
  extra: Record<string, unknown>,
) {
  return {
    _id: new ObjectId(),
    title: 'Seeded item',
    description: 'Seeded description for analytics',
    images: [],
    price: 100_000,
    categoryId: electronicsId,
    condition: 'used',
    location: 'Dhaka',
    sellerId: seller._id,
    status: 'approved',
    isFeatured: false,
    views: 0,
    isDeleted: false,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

function orderDoc(
  extra: Record<string, unknown>,
) {
  return {
    _id: new ObjectId(),
    buyerId: buyer._id,
    sellerId: seller._id,
    listingId: new ObjectId(),
    amount: 100_000,
    status: 'pending',
    paymentStatus: 'unpaid',
    shippingAddress: {
      fullName: 'Bilal Buyer',
      phone: '+8801711000000',
      addressLine: 'House 1, Road 1',
      city: 'Dhaka',
      postcode: '1205',
    },
    listingSnapshot: { title: 'Seeded item', price: 100_000, condition: 'used' },
    timeline: { placedAt: now },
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
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: 'test-key',
    CLOUDINARY_API_SECRET: 'test-secret',
  });

  const { default: app } = await import('../src/app.js');
  const dbModule = await import('../src/config/db.js');
  db = await dbModule.connectDb();
  disconnect = dbModule.disconnectDb;

  await db.collection('categories').insertMany([
    { _id: electronicsId, name: 'Electronics', slug: 'electronics', isActive: true, createdAt: now, updatedAt: now },
    { _id: furnitureId, name: 'Furniture', slug: 'furniture', isActive: true, createdAt: now, updatedAt: now },
    { _id: emptyCategoryId, name: 'Empty Cat', slug: 'empty-cat', isActive: false, createdAt: now, updatedAt: now },
  ]);

  const wishlistSeed = [new ObjectId(), new ObjectId()];
  await db.collection('users').insertMany([
    { ...seller, isBanned: false },
    { ...seller2, isBanned: false },
    { ...pendingSeller, isBanned: false },
    { ...rejectedSeller, isBanned: false },
    { ...buyer, isBanned: false, wishlist: wishlistSeed },
    { ...buyer2, isBanned: false },
    { ...bannedUser }, // only for the admin banned count; never signs in
    { ...admin, isBanned: false },
  ]);

  // Listings for `seller`: 3 approved (Electronics), 1 pending, 1 sold,
  // 1 rejected (Furniture), 1 soft-deleted approved (must be excluded).
  await db.collection('listings').insertMany([
    listingDoc({ title: 'Phone A', views: 50, createdAt: monthAgo(0) }),
    listingDoc({ title: 'Phone B', views: 500, createdAt: monthAgo(1) }),
    listingDoc({ title: 'Phone C', views: 5, createdAt: monthAgo(1) }),
    listingDoc({ title: 'Pending thing', status: 'pending', createdAt: monthAgo(2) }),
    listingDoc({ title: 'Sold thing', status: 'sold', createdAt: monthAgo(2) }),
    listingDoc({ title: 'Rejected thing', status: 'rejected', categoryId: furnitureId, createdAt: monthAgo(2) }),
    listingDoc({ title: 'Deleted thing', isDeleted: true, createdAt: monthAgo(0) }),
    listingDoc({ title: 'Other seller phone', sellerId: seller2._id, views: 999, createdAt: monthAgo(0) }),
  ]);

  // Orders for seller+buyer: paid this month (delivered 300_000), paid last
  // month (confirmed 200_000), unpaid pending (100_000), paid+shipped by
  // buyer2 (400_000), refunded (150_000, 3 months ago).
  const paidThisMonth = orderDoc({
    amount: 300_000, status: 'delivered', paymentStatus: 'paid',
    createdAt: monthAgo(0), buyerId: buyer._id,
    listingSnapshot: { title: 'Phone A', price: 300_000, condition: 'used' },
  });
  await db.collection('orders').insertMany([
    paidThisMonth,
    orderDoc({ amount: 200_000, status: 'confirmed', paymentStatus: 'paid', createdAt: monthAgo(1) }),
    orderDoc({ amount: 100_000, status: 'pending', paymentStatus: 'unpaid', createdAt: monthAgo(0) }),
    orderDoc({ amount: 400_000, status: 'shipped', paymentStatus: 'paid', createdAt: monthAgo(1), buyerId: buyer2._id }),
    orderDoc({ amount: 150_000, status: 'refunded', paymentStatus: 'refunded', createdAt: monthAgo(3) }),
    orderDoc({ amount: 700_000, status: 'delivered', paymentStatus: 'paid', createdAt: monthAgo(0), sellerId: seller2._id, buyerId: buyer2._id }),
  ]);

  // Payments: 2 paid this month, 1 paid last month, 1 refund pair
  // (original flipped to refunded + refund row) 3 months ago.
  const pay = (extra: Record<string, unknown>) => ({
    _id: new ObjectId(),
    orderId: new ObjectId(),
    transactionId: `GRB-X-${new ObjectId().toHexString().slice(0, 8)}`,
    amount: 100_000,
    method: 'sslcommerz',
    status: 'paid',
    type: 'payment',
    buyerId: buyer._id,
    sellerId: seller._id,
    createdAt: monthAgo(0),
    updatedAt: now,
    ...extra,
  });
  await db.collection('payments').insertMany([
    pay({ amount: 300_000 }),
    pay({ amount: 200_000 }),
    pay({ amount: 400_000, createdAt: monthAgo(1), buyerId: buyer2._id }),
    pay({ amount: 700_000, createdAt: monthAgo(0), sellerId: seller2._id, buyerId: buyer2._id }),
    pay({ amount: 150_000, status: 'refunded', createdAt: monthAgo(3) }),
    pay({ type: 'refund', status: 'refunded', amount: 150_000, createdAt: monthAgo(3) }),
    pay({ status: 'pending', amount: 999_000, createdAt: monthAgo(0) }),
  ]);

  // Reviews for seller: 5★ + 4★ by buyer (delivered), 2★ by buyer2.
  await db.collection('reviews').insertMany([
    { _id: new ObjectId(), orderId: paidThisMonth._id, reviewerId: buyer._id, sellerId: seller._id, listingId: new ObjectId(), rating: 5, comment: 'Excellent item exactly as described!', createdAt: monthAgo(0) },
    { _id: new ObjectId(), orderId: new ObjectId(), reviewerId: buyer._id, sellerId: seller._id, listingId: new ObjectId(), rating: 4, comment: 'Good item and honest seller overall.', createdAt: monthAgo(1) },
    { _id: new ObjectId(), orderId: new ObjectId(), reviewerId: buyer2._id, sellerId: seller._id, listingId: new ObjectId(), rating: 2, comment: 'Below expectations for the price.', createdAt: monthAgo(1) },
  ]);

  // Seller applications: 2 approved (reviewed 10h after submit), 1 rejected
  // (reviewed 50h after), 1 pending — all submitted 2 months ago.
  const submitted = monthAgo(2);
  await db.collection('sellerApplications').insertMany([
    { _id: new ObjectId(), userId: seller._id, businessName: 'Sadia Store', businessDescription: 'x', nidOrDocument: 'd', status: 'approved', source: 'upgrade', reviewedAt: new Date(submitted.getTime() + 10 * 3600_000), createdAt: submitted },
    { _id: new ObjectId(), userId: seller2._id, businessName: 'Second', businessDescription: 'x', nidOrDocument: 'd', status: 'approved', source: 'upgrade', reviewedAt: new Date(submitted.getTime() + 10 * 3600_000), createdAt: submitted },
    { _id: new ObjectId(), userId: pendingSeller._id, businessName: 'Pending Co', businessDescription: 'x', nidOrDocument: 'd', status: 'rejected', source: 'upgrade', reviewedAt: new Date(submitted.getTime() + 50 * 3600_000), createdAt: submitted },
    { _id: new ObjectId(), userId: new ObjectId(), businessName: 'Waiting Co', businessDescription: 'x', nidOrDocument: 'd', status: 'pending', source: 'upgrade', createdAt: submitted },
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
});

async function call(method: string, path: string, who?: Who) {
  const headers: Record<string, string> = {};
  if (who) headers.Authorization = `Bearer ${tokens[who]}`;
  const res = await fetch(apiUrl + path, { method, headers });
  const json: any = await res.json().catch(() => null);
  return { status: res.status, data: json?.data, json };
}

test('buyer analytics: totals, status buckets, monthly spend, wishlist, recents', async () => {
  const res = await call('GET', '/analytics/buyer', 'buyer');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const d = res.data;
  // Buyer orders: delivered 300k (paid), confirmed 200k (paid), pending
  // unpaid 100k, refunded 150k → totalOrders 4, totalSpent paid-only 500k.
  assert.equal(d.totalOrders, 4);
  assert.equal(d.totalSpent, 500_000);
  assert.equal(d.totalSpentFormatted, '৳ 5,000');
  assert.equal(d.delivered, 1);
  assert.equal(d.wishlistCount, 2);
  const byStatus = Object.fromEntries(d.byStatus.map((r: any) => [r.status, r.count]));
  assert.deepEqual(
    [byStatus.delivered, byStatus.confirmed, byStatus.pending, byStatus.refunded],
    [1, 1, 1, 1],
  );
  assert.equal(d.monthlySpend.length, 6, 'six month window, gap-filled');
  const thisMonthSpend = d.monthlySpend.find((r: any) => r.month === monthKey(now));
  assert.deepEqual([thisMonthSpend.spent, thisMonthSpend.orders], [300_000, 1]);
  const lastMonthSpend = d.monthlySpend.find((r: any) => r.month === monthKey(monthAgo(1)));
  assert.deepEqual([lastMonthSpend.spent, lastMonthSpend.orders], [200_000, 1]);
  assert.ok(d.monthlySpend.some((r: any) => r.spent === 0 && r.orders === 0), 'empty months zero-filled');
  assert.ok(d.monthlySpend.length <= 6 && d.recentOrders.length <= 5);
  assert.ok(d.recentOrders.every((o: any) => o.listingTitle), 'snapshot fallback title');
  assert.equal(d.recentReviews.length, 2);
  assert.ok(d.recentReviews.every((r: any) => r.listing === undefined || r.listing === null || r.listing.title !== undefined));

  // Scope comes from the token: buyer2 sees only their own figures.
  const other = await call('GET', '/analytics/buyer', 'buyer2');
  assert.equal(other.data.totalOrders, 2);
  assert.equal(other.data.totalSpent, 1_100_000);
  assert.equal(other.data.wishlistCount, 0);

  assert.equal((await call('GET', '/analytics/buyer')).status, 401);
  assert.equal((await call('GET', '/analytics/buyer', 'admin')).status, 403);
});

test('seller analytics: listing buckets, revenue rules, monthly gap-fill, recents', async () => {
  const res = await call('GET', '/analytics/seller', 'seller');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const d = res.data;
  assert.deepEqual(
    [d.listings.total, d.listings.approved, d.listings.pending, d.listings.sold, d.listings.rejected],
    [6, 3, 1, 1, 1],
    'soft-deleted excluded from total',
  );
  assert.deepEqual(
    [d.orders.total, d.orders.pendingShipments, d.orders.delivered],
    [5, 1, 1],
    'pendingShipments = confirmed+paid only',
  );
  // Revenue: paid only (300k + 200k + 400k), refunded excluded from total.
  assert.equal(d.revenue.total, 900_000);
  assert.equal(d.revenue.refunded, 150_000);
  assert.equal(d.revenue.net, 750_000);
  assert.equal(d.revenue.thisMonth, 300_000);
  assert.equal(d.monthlyRevenue.length, 6);
  assert.deepEqual(
    d.monthlyRevenue.map((r: any) => r.month),
    [...d.monthlyRevenue.map((r: any) => r.month)].sort(),
    'chronological',
  );
  const thisMonth = d.monthlyRevenue.find((r: any) => r.month === monthKey(now));
  assert.deepEqual([thisMonth.revenue, thisMonth.orders], [300_000, 1]);
  const distTotal = d.statusDistribution.reduce((s: number, r: any) => s + r.count, 0);
  assert.equal(distTotal, 6);
  assert.equal(d.topListings[0].views, 500, 'own most-viewed listing (seller2’s 999-view listing excluded)');
});

test('seller analytics access guards', async () => {
  assert.equal((await call('GET', '/analytics/seller', 'buyer')).status, 403);
  assert.equal((await call('GET', '/analytics/seller', 'pendingSeller')).status, 403, 'pending seller gated');
  assert.equal((await call('GET', '/analytics/seller')).status, 401);
});

test('admin analytics: users/sellers/listings/orders/revenue/queue', async () => {
  const res = await call('GET', '/analytics/admin', 'admin');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const d = res.data;
  assert.deepEqual(
    [d.users.total, d.users.buyers, d.users.sellers, d.users.admins, d.users.banned],
    [8, 3, 4, 1, 1],
  );
  assert.deepEqual(
    [d.sellers.total, d.sellers.pending, d.sellers.approved, d.sellers.rejected],
    [4, 1, 2, 1],
  );
  assert.deepEqual(
    [d.listings.total, d.listings.approved, d.listings.pending, d.listings.sold, d.listings.rejected],
    [7, 4, 1, 1, 1],
  );
  assert.deepEqual(
    [d.orders.total, d.orders.delivered, d.orders.confirmed, d.orders.shipped, d.orders.pending, d.orders.refunded],
    [6, 2, 1, 1, 1, 1],
  );
  assert.equal(d.revenue.total, 1_600_000, 'all paid orders incl. other seller');
  assert.equal(d.revenue.refunded, 150_000);
  assert.equal(d.revenue.net, 1_450_000);
  assert.deepEqual([d.queue.pendingApplications, d.queue.pendingListings], [1, 1]);
  assert.deepEqual(
    [d.sellerApplications.total, d.sellerApplications.pending, d.sellerApplications.approved, d.sellerApplications.rejected],
    [4, 1, 2, 1],
  );
  assert.equal((await call('GET', '/analytics/admin', 'seller')).status, 403);
});

test('admin trends: monthly orders/listings with gap-filled zeros and validation', async () => {
  const res = await call('GET', '/analytics/admin/trends?months=3', 'admin');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.data.months, 3);
  assert.equal(res.data.orders.length, 3);
  assert.equal(res.data.listings.length, 3);
  const currentOrders = res.data.orders.find((r: any) => r.month === monthKey(now));
  // Paid this month: buyer 300k + seller2's buyer 700k → orders 2 are
  // delivered+pending+... count all orders created this month: paidThisMonth
  // (delivered), pending unpaid, seller2 delivered = 3 orders, revenue paid 1_000_000.
  assert.equal(currentOrders.orders, 3);
  assert.equal(currentOrders.revenue, 1_000_000);
  assert.equal(currentOrders.delivered, 2);
  const currentListings = res.data.listings.find((r: any) => r.month === monthKey(now));
  assert.equal(currentListings.created, 2, 'Phone A + other seller phone (soft-deleted excluded)');
  assert.equal(currentListings.approved, 2);

  const def = await call('GET', '/analytics/admin/trends', 'admin');
  assert.equal(def.data.orders.length, 6, 'default 6 months');
  assert.equal((await call('GET', '/analytics/admin/trends?months=0', 'admin')).status, 422);
  assert.equal((await call('GET', '/analytics/admin/trends?months=99', 'admin')).status, 422);
  assert.equal((await call('GET', '/analytics/admin/trends?months=abc', 'admin')).status, 422);
});

test('popular categories and admin revenue ledger aggregations', async () => {
  const cats = await call('GET', '/analytics/admin/categories', 'admin');
  assert.equal(cats.status, 200, JSON.stringify(cats.json));
  assert.equal(cats.data[0].slug, 'electronics');
  const electronics = cats.data.find((c: any) => c.slug === 'electronics');
  // 6 electronics listings for seller (incl. soft-deleted excluded by lookup
  // match) + 1 seller2 = 7 total, 6 non-deleted... deleted excluded → 6? seller
  // electronics: Phone A/B/C approved, pending, sold = 5 + other seller = 6.
  assert.equal(electronics.listingCount, 6);
  assert.equal(electronics.approvedCount, 4);
  assert.equal(electronics.totalViews, 50 + 500 + 5 + 0 + 0 + 999);
  const empty = cats.data.find((c: any) => c.slug === 'empty-cat');
  assert.equal(empty.listingCount, 0);
  assert.equal(empty.avgPrice, 0);

  const revenue = await call('GET', '/analytics/admin/revenue', 'admin');
  assert.equal(revenue.status, 200, JSON.stringify(revenue.json));
  // Paid originals: 300+200+400+700 (+150 refunded original counts as taken)
  assert.equal(revenue.data.totalPaid, 1_750_000);
  assert.equal(revenue.data.totalRefunded, 150_000, 'only the refund row, no double-count');
  assert.equal(revenue.data.netRevenue, 1_600_000);
  assert.equal(revenue.data.paidCount, 4);
  assert.equal(revenue.data.count, 7);
  assert.equal(revenue.data.byMethod[0].method, 'sslcommerz');
  assert.equal(revenue.data.byMethod[0].total, 1_600_000, 'byMethod is currently-paid rows');
  const thisMonth = revenue.data.monthly.find((r: any) => r.month === monthKey(now));
  // 300k + 200k + 700k paid payments were seeded this month.
  assert.equal(thisMonth.revenue, 1_200_000);
  assert.equal(thisMonth.transactions, 3);
});

test('seller application statistics: buckets, monthly approval rate, review time', async () => {
  const res = await call('GET', '/analytics/admin/seller-applications', 'admin');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const byStatus = Object.fromEntries(res.data.byStatus.map((r: any) => [r.status, r.count]));
  assert.deepEqual([byStatus.pending, byStatus.approved, byStatus.rejected], [1, 2, 1]);
  assert.equal(res.data.monthlyTrend.length, 1);
  const row = res.data.monthlyTrend[0];
  assert.equal(row.month, monthKey(monthAgo(2)));
  assert.deepEqual([row.submitted, row.approved, row.rejected], [4, 2, 1]);
  assert.equal(row.approvalRate, 50);
  // (10h + 10h + 50h) / 3 = 23.3h
  assert.equal(res.data.avgReviewTimeHours, 23.3);
  assert.equal((await call('GET', '/analytics/admin/seller-applications', 'buyer')).status, 403);
});

test('public analytics exposes only aggregate counters', async () => {
  const res = await call('GET', '/analytics/public');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.data, {
    verifiedSellers: 2,
    activeListings: 4,
    completedOrders: 2,
    categories: 2,
  });
  assert.ok(!('totalRevenue' in res.data) && !('revenue' in res.data));
});

test('a user with no orders gets zeroed defaults, never undefined', async () => {
  const fresh = await call('GET', '/analytics/buyer', 'seller2');
  assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
  assert.equal(fresh.data.totalOrders, 0);
  assert.equal(fresh.data.totalSpent, 0);
  assert.equal(fresh.data.delivered, 0);
  assert.deepEqual(fresh.data.byStatus, []);
  assert.equal(fresh.data.wishlistCount, 0);
  assert.equal(fresh.data.monthlySpend.length, 6);
  assert.ok(fresh.data.monthlySpend.every((r: any) => r.spent === 0 && r.orders === 0));
  assert.deepEqual(fresh.data.recentOrders, []);
  assert.deepEqual(fresh.data.recentReviews, []);
});
