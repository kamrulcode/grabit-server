// Integration tests for MongoDB-backed public listing search (docs/08 §6.1,
// Challenge 2): keyword, category, price, condition, location, sorts and
// pagination are executed as MongoDB query operators with validated query
// params, and the base `status: 'approved', isDeleted: false` filter can
// never be overridden from the query string.
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/listing-search.test.ts
//
// Listings are seeded directly (this suite never creates listings over HTTP,
// so it does not need a replica set). A standalone local mongod works.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { ObjectId, type Db } from 'mongodb';

const base = process.env.TEST_MONGODB_URI;
if (!base || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(base)) {
  throw new Error('Set TEST_MONGODB_URI to a local mongodb:// server');
}
const [host, params] = base.split('?') as [string, string?];
const uri = `${host.replace(/\/+$/, '').replace(/(mongodb:\/\/[^/]+).*/, '$1')}/grabit_search_test_${process.pid}${params ? `?${params}` : ''}`;

let db: Db;
let api: Server;
let apiUrl: string;
let disconnect: () => Promise<void>;

const sellerId = new ObjectId();
const bannedSellerId = new ObjectId();
const suspendedSellerId = new ObjectId();
const electronicsId = new ObjectId();
const furnitureId = new ObjectId();
const sportsId = new ObjectId();

const day = (d: number) => new Date(Date.UTC(2026, 0, d));
const listing = (overrides: Record<string, unknown>) => ({
  _id: new ObjectId(),
  images: ['https://res.cloudinary.com/x/image/upload/v1/a.jpg'],
  isDeleted: false,
  isFeatured: false,
  status: 'approved',
  views: 0,
  sellerId,
  createdAt: day(1),
  updatedAt: day(1),
  ...overrides,
});

// Prices are integer poisha in storage; the query bounds arrive in BDT.
const visible = [
  listing({
    title: 'Walnut study desk',
    description: 'Solid walnut desk with two drawers',
    price: 500_000,
    categoryId: furnitureId,
    condition: 'used',
    location: 'Dhanmondi, Dhaka',
    isFeatured: true,
    views: 10,
    createdAt: day(5),
    updatedAt: day(5),
  }),
  listing({
    title: 'iPhone 12 128GB excellent',
    description: 'Battery health 89 percent, with box',
    price: 2_850_000,
    categoryId: electronicsId,
    condition: 'like-new',
    location: 'Dhaka',
    views: 500,
    createdAt: day(4),
    updatedAt: day(4),
  }),
  listing({
    title: 'Old desk lamp',
    description: 'Brass lamp for a study corner',
    price: 80_000,
    categoryId: furnitureId,
    condition: 'used',
    location: 'Chattogram',
    views: 3,
    createdAt: day(3),
    updatedAt: day(3),
  }),
  listing({
    title: 'Refurbished laptop pro',
    description: 'Fast laptop with a new battery',
    price: 4_500_000,
    categoryId: electronicsId,
    condition: 'refurbished',
    location: 'Sylhet',
    views: 100,
    createdAt: day(2),
    updatedAt: day(2),
  }),
  listing({
    title: 'New mountain bicycle',
    description: 'Trail ready frame, lights included',
    price: 1_200_000,
    categoryId: sportsId,
    condition: 'new',
    location: 'Dhaka',
    views: 50,
    createdAt: day(1),
    updatedAt: day(1),
  }),
];

const hidden = [
  listing({
    title: 'Walnut desk awaiting review',
    description: 'Pending walnut desk phone laptop',
    categoryId: furnitureId,
    status: 'pending',
    isFeatured: true,
    views: 9999,
    createdAt: day(9),
    updatedAt: day(9),
  }),
  listing({
    title: 'Rejected walnut desk',
    description: 'Rejected desk',
    categoryId: furnitureId,
    status: 'rejected',
    createdAt: day(9),
    updatedAt: day(9),
  }),
  listing({
    title: 'Deleted walnut desk',
    description: 'Deleted desk',
    categoryId: furnitureId,
    isDeleted: true,
    createdAt: day(9),
    updatedAt: day(9),
  }),
  listing({
    title: 'Phone from a banned seller',
    description: 'Phone desk laptop',
    categoryId: electronicsId,
    sellerId: bannedSellerId,
    createdAt: day(9),
    updatedAt: day(9),
  }),
  listing({
    title: 'Phone from a suspended seller',
    description: 'Phone desk laptop',
    categoryId: electronicsId,
    sellerId: suspendedSellerId,
    createdAt: day(9),
    updatedAt: day(9),
  }),
];

const titles = new Map(
  [...visible, ...hidden].map((l) => [l._id.toHexString(), l.title]),
);

before(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    MONGODB_URI: uri,
    MONGODB_DB_NAME: new URL(uri).pathname.slice(1),
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: 'test-key',
    CLOUDINARY_API_SECRET: 'test-secret',
  });

  const { default: app } = await import('../src/app.js');
  const dbModule = await import('../src/config/db.js');
  const { ensureListingIndexes } = await import(
    '../src/modules/listings/listing.service.js'
  );

  db = await dbModule.connectDb();
  disconnect = dbModule.disconnectDb;
  await ensureListingIndexes();

  await db.collection('users').insertMany([
    { _id: sellerId, name: 'Seller', role: 'seller', sellerStatus: 'approved', isBanned: false },
    { _id: bannedSellerId, name: 'Banned', role: 'seller', sellerStatus: 'approved', isBanned: true },
    { _id: suspendedSellerId, name: 'Suspended', role: 'seller', sellerStatus: 'suspended', isBanned: false },
  ]);
  await db.collection('categories').insertMany([
    { _id: electronicsId, name: 'Electronics', slug: 'electronics', isActive: true },
    { _id: furnitureId, name: 'Furniture', slug: 'furniture', isActive: true },
    { _id: sportsId, name: 'Sports', slug: 'sports', isActive: true },
  ]);
  await db.collection('listings').insertMany([...visible, ...hidden]);

  api = createServer(app);
  await new Promise<void>((resolve) => api.listen(0, resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}/api/v1/listings`;
});

after(async () => {
  api?.close();
  await db?.dropDatabase();
  await disconnect?.();
});

async function browse(path: string) {
  const res = await fetch(apiUrl + path);
  const json: any = await res.json();
  return { status: res.status, json, data: json?.data, meta: json?.meta };
}

async function titlesFor(path: string): Promise<string[]> {
  const res = await browse(path);
  assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.json)}`);
  return res.data.map((l: any) => titles.get(l._id) ?? l.title);
}

test('base filter: only approved, non-deleted, non-banned listings are public', async () => {
  const all = await titlesFor('');
  assert.deepEqual(all, visible.map((l) => l.title), 'newest first by default');

  for (const path of [
    '?status=pending',
    '?status=rejected',
    '?search=walnut',
    '?search=phone',
    '?isFeatured=true',
    `?category=${furnitureId.toHexString()}`,
  ]) {
    const found = await titlesFor(path);
    for (const h of hidden) {
      assert.ok(!found.includes(h.title), `${path} leaked ${h.title}`);
    }
  }
});

test('keyword search covers title and description, case-insensitively', async () => {
  assert.deepEqual(await titlesFor('?search=desk'), [
    'Walnut study desk',
    'Old desk lamp',
  ]);
  assert.deepEqual(await titlesFor('?search=IPHONE'), [
    'iPhone 12 128GB excellent',
  ]);
  assert.deepEqual(await titlesFor('?search=trail'), ['New mountain bicycle']);
  assert.deepEqual(await titlesFor('?search=battery'), [
    'iPhone 12 128GB excellent',
    'Refurbished laptop pro',
  ]);
  // $text default semantics: terms are OR-ed, not a contiguous phrase.
  assert.deepEqual(await titlesFor('?search=walnut+brass'), [
    'Walnut study desk',
    'Old desk lamp',
  ]);
  assert.deepEqual(await titlesFor('?search=nonexistentterm'), []);
  // Regex metacharacters are literal text, never a pattern.
  assert.deepEqual(await titlesFor('?search=.%2A'), []);
  assert.deepEqual(await titlesFor('?search=%5Ba-z%5D%2B'), []);
});

test('category, price, condition and location filters run inside MongoDB', async () => {
  assert.deepEqual(
    await titlesFor(`?category=${electronicsId.toHexString()}`),
    ['iPhone 12 128GB excellent', 'Refurbished laptop pro'],
  );
  assert.deepEqual(await titlesFor(`?category=${new ObjectId().toHexString()}`), []);

  assert.deepEqual(await titlesFor('?minPrice=10000'), [
    'iPhone 12 128GB excellent',
    'Refurbished laptop pro',
    'New mountain bicycle',
  ]);
  assert.deepEqual(await titlesFor('?maxPrice=5000'), [
    'Walnut study desk',
    'Old desk lamp',
  ]);
  assert.deepEqual(await titlesFor('?minPrice=5000&maxPrice=5000'), [
    'Walnut study desk',
  ]);

  assert.deepEqual(await titlesFor('?condition=used'), [
    'Walnut study desk',
    'Old desk lamp',
  ]);
  assert.deepEqual(await titlesFor('?condition=used&condition=new'), [
    'Walnut study desk',
    'Old desk lamp',
    'New mountain bicycle',
  ]);
  assert.deepEqual(await titlesFor('?condition=used,like-new'), [
    'Walnut study desk',
    'iPhone 12 128GB excellent',
    'Old desk lamp',
  ]);

  assert.deepEqual(await titlesFor('?location=dhaka'), [
    'Walnut study desk',
    'iPhone 12 128GB excellent',
    'New mountain bicycle',
  ]);
  assert.deepEqual(await titlesFor('?location=DHAKA'), await titlesFor('?location=dhaka'));
  assert.deepEqual(await titlesFor('?location=chatto'), ['Old desk lamp']);
  assert.deepEqual(await titlesFor('?location=.%2A'), []);

  assert.deepEqual(
    await titlesFor(
      `?search=desk&category=${furnitureId.toHexString()}&minPrice=100&maxPrice=6000&condition=used&location=dhaka`,
    ),
    ['Walnut study desk'],
  );
});

test('sorts: price-asc, price-desc, newest, popular', async () => {
  assert.deepEqual(await titlesFor('?sort=price-asc'), [
    'Old desk lamp',
    'Walnut study desk',
    'New mountain bicycle',
    'iPhone 12 128GB excellent',
    'Refurbished laptop pro',
  ]);
  assert.deepEqual(await titlesFor('?sort=price-desc'), [
    'Refurbished laptop pro',
    'iPhone 12 128GB excellent',
    'New mountain bicycle',
    'Walnut study desk',
    'Old desk lamp',
  ]);
  assert.deepEqual(await titlesFor('?sort=newest'), visible.map((l) => l.title));
  assert.deepEqual(await titlesFor('?sort=popular'), [
    'iPhone 12 128GB excellent',
    'Refurbished laptop pro',
    'New mountain bicycle',
    'Walnut study desk',
    'Old desk lamp',
  ]);
});

test('pagination is server-side with accurate meta', async () => {
  const page1 = await browse('?limit=2&page=1');
  assert.deepEqual(page1.meta, { page: 1, limit: 2, total: 5, totalPages: 3 });
  assert.deepEqual(
    page1.data.map((l: any) => titles.get(l._id)),
    ['Walnut study desk', 'iPhone 12 128GB excellent'],
  );

  const page3 = await browse('?limit=2&page=3');
  assert.deepEqual(page3.data.map((l: any) => titles.get(l._id)), [
    'New mountain bicycle',
  ]);

  const beyond = await browse('?limit=2&page=4');
  assert.deepEqual(beyond.data, []);
  assert.deepEqual(beyond.meta, { page: 4, limit: 2, total: 5, totalPages: 3 });

  // The filtered total (not the whole catalogue) drives pagination.
  const filtered = await browse('?search=desk&limit=1&page=2');
  assert.deepEqual(filtered.meta, { page: 2, limit: 1, total: 2, totalPages: 2 });
});

test('isFeatured, sellerId and exclude filters', async () => {
  assert.deepEqual(await titlesFor('?isFeatured=true'), ['Walnut study desk']);
  assert.deepEqual(
    await titlesFor(`?sellerId=${sellerId.toHexString()}`),
    visible.map((l) => l.title),
  );
  assert.deepEqual(
    await titlesFor(`?sellerId=${bannedSellerId.toHexString()}`),
    [],
  );
  assert.deepEqual(
    await titlesFor(`?exclude=${visible[0]._id.toHexString()}`),
    visible.slice(1).map((l) => l.title),
  );
});

test('invalid query parameters are 422, empty filter values are unset', async () => {
  for (const path of [
    '?minPrice=9000&maxPrice=100',
    '?minPrice=abc',
    '?minPrice=-1',
    '?maxPrice=10.5',
    '?sort=bogus',
    '?sort=-price',
    '?condition=broken',
    '?category=not-an-object-id',
    '?sellerId=x',
    '?exclude=x',
    '?page=0',
    '?page=abc',
    '?limit=0',
    '?limit=101',
    '?limit=999999',
    '?isFeatured=yes',
  ]) {
    const res = await browse(path);
    assert.equal(res.status, 422, `${path} -> ${res.status}`);
    assert.equal(res.json.success, false);
  }

  // Empty URL filter values mean "not set", never a 0 bound or an empty page.
  for (const path of ['?minPrice=', '?maxPrice=', '?search=', '?condition=']) {
    assert.deepEqual(
      await titlesFor(path),
      visible.map((l) => l.title),
      path,
    );
  }
});

test('keyword search still works without a text index (regex fallback)', async () => {
  const listings = db.collection('listings');
  await listings.dropIndex('title_text_description_text');

  assert.deepEqual(await titlesFor('?search=desk'), [
    'Walnut study desk',
    'Old desk lamp',
  ]);
  // Multi-term search keeps $text's OR semantics in the fallback too.
  assert.deepEqual(await titlesFor('?search=walnut+brass'), [
    'Walnut study desk',
    'Old desk lamp',
  ]);
  assert.deepEqual(await titlesFor('?search=.%2A'), []);

  await listings.createIndex({ title: 'text', description: 'text' });
});
