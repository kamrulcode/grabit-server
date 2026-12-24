// Integration tests for categories, listings and listing images. They run the
// real app (routes, JWT verification, MongoDB); only Cloudinary is stubbed.
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/category-listing.test.ts
//
// Point it at a LOCAL server. A replica set exercises the transaction paths.
// The test creates its own database and drops it afterwards.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, mock, test } from 'node:test';
import { v2 as cloudinary } from 'cloudinary';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ObjectId, type Db } from 'mongodb';

const base = process.env.TEST_MONGODB_URI;
if (!base || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(base)) {
  throw new Error('Set TEST_MONGODB_URI to a local mongodb:// server');
}
const [host, params] = base.split('?') as [string, string?];
const uri = `${host.replace(/\/+$/, '').replace(/(mongodb:\/\/[^/]+).*/, '$1')}/grabit_test_${process.pid}${params ? `?${params}` : ''}`;

const users = {
  admin: { _id: new ObjectId(), role: 'admin' },
  buyer: { _id: new ObjectId(), role: 'user' },
  seller: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved' },
  other: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved' },
  waiting: { _id: new ObjectId(), role: 'seller', sellerStatus: 'pending' },
};
type Who = keyof typeof users;

const tokens = {} as Record<Who, string>;
let db: Db;
let api: Server;
let auth: Server;
let apiUrl: string;
let disconnect: () => Promise<void>;
let uploads = 0;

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

  mock.method(cloudinary.uploader, 'upload_stream', ((
    options: { folder: string },
    done: (error: unknown, result: unknown) => void,
  ) => ({
    end: () => {
      const publicId = `${options.folder}/img${++uploads}`;
      done(null, { public_id: publicId, secure_url: imageUrl(publicId) });
    },
  })) as never);
  mock.method(cloudinary.uploader, 'destroy', (async () => ({ result: 'ok' })) as never);

  const { default: app } = await import('../src/app.js');
  const dbModule = await import('../src/config/db.js');
  const { ensureCategoryIndexes } = await import('../src/modules/categories/category.service.js');
  const { ensureListingIndexes } = await import('../src/modules/listings/listing.service.js');
  db = await dbModule.connectDb();
  disconnect = dbModule.disconnectDb;
  await ensureCategoryIndexes();
  await ensureListingIndexes();

  await db.collection('users').insertMany(
    Object.entries(users).map(([name, user]) => ({
      ...user,
      name,
      email: `${name}@example.test`,
      isBanned: false,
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
  mock.restoreAll();
});

function imageUrl(publicId: string): string {
  return `https://res.cloudinary.com/test-cloud/image/upload/v1/${publicId}.jpg`;
}

async function call(method: string, path: string, who?: Who, body?: unknown) {
  const headers: Record<string, string> = {};
  if (who) headers.Authorization = `Bearer ${tokens[who]}`;
  const init: RequestInit = { method, headers };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(apiUrl + path, init);
  const json: any = res.status === 204 ? null : await res.json();
  return { status: res.status, data: json?.data, meta: json?.meta, json };
}

async function newCategory(name: string): Promise<string> {
  const res = await call('POST', '/categories', 'admin', { name });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.data._id;
}

const listingBody = (categoryId: string, extra: Record<string, unknown> = {}) => ({
  title: 'Walnut study desk',
  description: 'Solid walnut desk in good condition, two drawers.',
  images: [imageUrl(`grabit/listings/${users.seller._id}/desk`)],
  price: 5000,
  categoryId,
  condition: 'used',
  location: 'Dhaka',
  ...extra,
});

async function newListing(categoryId: string, extra: Record<string, unknown> = {}) {
  const res = await call('POST', '/listings', 'seller', listingBody(categoryId, extra));
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.data._id as string;
}

/** Ids visible through each public listing surface. */
async function publiclyVisible(id: string) {
  const has = (res: { data: { _id: string }[] }) => res.data.some((l) => l._id === id);
  return {
    browse: has(await call('GET', '/listings?limit=100')),
    featured: has(await call('GET', '/listings?isFeatured=true')),
    detail: (await call('GET', `/listings/${id}`)).status === 200,
  };
}
const hidden = { browse: false, featured: false, detail: false };

test('category CRUD, validation and permissions', async () => {
  assert.equal((await call('POST', '/categories', undefined, { name: 'Toys' })).status, 401);
  assert.equal((await call('POST', '/categories', 'seller', { name: 'Toys' })).status, 403);
  assert.equal((await call('POST', '/categories', 'admin', {})).status, 422);
  assert.equal((await call('POST', '/categories', 'admin', { name: '!!!' })).status, 422);

  const first = await newCategory('Home Garden');
  assert.equal((await call('POST', '/categories', 'admin', { name: 'home garden' })).status, 409);
  const second = await call('POST', '/categories', 'admin', { name: 'Home-Garden' });
  assert.equal(second.data.slug, 'home-garden-2', 'slugs stay unique');

  const renamed = await call('PATCH', `/categories/${first}`, 'admin', { name: 'Outdoor' });
  assert.equal(renamed.data.slug, 'outdoor');
  assert.equal((await call('GET', '/categories/home-garden')).data._id, first, 'old slug still works');

  await call('PATCH', `/categories/${first}`, 'admin', { isActive: false });
  const publicList = await call('GET', '/categories');
  assert.ok(!publicList.data.some((c: any) => c._id === first), 'inactive hidden by default');
  assert.equal((await call('GET', `/categories/${first}`)).status, 404);
  const adminList = await call('GET', '/categories/admin/all?search=outd&limit=1', 'admin');
  assert.equal(adminList.data[0]._id, first);
  assert.deepEqual(adminList.meta, { page: 1, limit: 1, total: 1, totalPages: 1 });
  assert.ok(!('listingWrites' in adminList.data[0]));

  assert.equal((await call('DELETE', `/categories/${first}`, 'admin')).status, 204);
  assert.equal((await call('DELETE', `/categories/${first}`, 'admin')).status, 404);
});

test('listing moderation, visibility, editing and views', async () => {
  const category = await newCategory('Furniture');

  assert.equal((await call('POST', '/listings', 'buyer', listingBody(category))).status, 403);
  assert.equal((await call('POST', '/listings', 'waiting', listingBody(category))).status, 403);
  const id = await newListing(category, { status: 'approved', isFeatured: true, views: 99 });
  let stored = await db.collection('listings').findOne({ _id: new ObjectId(id) });
  assert.deepEqual(
    [stored?.status, stored?.isFeatured, stored?.views],
    ['pending', false, 0],
    'client cannot choose moderation fields',
  );

  assert.deepEqual(await publiclyVisible(id), hidden, 'pending');
  assert.equal((await call('GET', `/listings/${id}`, 'other')).status, 404);
  assert.equal((await call('GET', `/listings/${id}`, 'seller')).status, 200);
  assert.ok(!(await call('GET', '/listings/locations')).data.includes('Dhaka'));
  stored = await db.collection('listings').findOne({ _id: new ObjectId(id) });
  assert.equal(stored?.views, 0, 'pending listings collect no views');

  for (const action of ['approve', 'reject', 'feature']) {
    const res = await call('PATCH', `/listings/${id}/${action}`, 'seller', {
      reason: 'Not good enough at all',
      isFeatured: true,
    });
    assert.equal(res.status, 403, `${action} is admin only`);
  }
  assert.equal((await call('PATCH', `/listings/${id}/feature`, 'admin', { isFeatured: true })).status, 409);
  assert.equal((await call('PATCH', `/listings/${id}/reject`, 'admin', {})).status, 422);
  const rejected = await call('PATCH', `/listings/${id}/reject`, 'admin', { reason: 'Photos are too blurry' });
  assert.equal(rejected.data.rejectionReason, 'Photos are too blurry');
  assert.deepEqual(await publiclyVisible(id), hidden, 'rejected');
  assert.equal((await call('PATCH', `/listings/${id}/approve`, 'admin')).status, 409);

  assert.equal((await call('PATCH', `/listings/${id}`, 'other', { title: 'Hijacked title' })).status, 403);
  const resubmitted = await call('PATCH', `/listings/${id}`, 'seller', { title: 'Walnut desk, new photos' });
  assert.equal(resubmitted.data.status, 'pending');
  assert.equal(resubmitted.data.rejectionReason, undefined);

  assert.equal((await call('PATCH', `/listings/${id}/approve`, 'admin')).status, 200);
  assert.equal((await call('PATCH', `/listings/${id}/feature`, 'admin', { isFeatured: true })).status, 200);
  assert.deepEqual(await publiclyVisible(id), { browse: true, featured: true, detail: true });
  const views = (await call('GET', `/listings/${id}`)).data.views;
  assert.equal((await call('GET', `/listings/${id}`)).data.views, views + 1);

  const edited = await call('PATCH', `/listings/${id}`, 'seller', { price: 4500 });
  assert.deepEqual([edited.data.status, edited.data.isFeatured], ['pending', false]);
  assert.deepEqual(await publiclyVisible(id), hidden, 'edited listing awaits review');
});

test('concurrent approve and reject: only one wins', async () => {
  const category = await newCategory('Books');
  for (let i = 0; i < 5; i++) {
    const id = await newListing(category);
    const results = await Promise.all([
      call('PATCH', `/listings/${id}/approve`, 'admin'),
      call('PATCH', `/listings/${id}/reject`, 'admin', { reason: 'Duplicate of another ad' }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  }
});

test('deleting listings and categories keeps order history', async () => {
  const category = await newCategory('Electronics');
  const id = await newListing(category);
  await call('PATCH', `/listings/${id}/approve`, 'admin');
  const order = {
    _id: new ObjectId(),
    buyerId: users.buyer._id,
    sellerId: users.seller._id,
    listingId: new ObjectId(id),
    amount: 500000,
    status: 'confirmed',
    paymentStatus: 'paid',
    listingSnapshot: { title: 'Walnut study desk', price: 500000 },
    createdAt: new Date(),
  };
  await db.collection('orders').insertOne({ ...order });

  assert.equal((await call('PATCH', `/listings/${id}`, 'seller', { price: 1 })).status, 409);
  const sameValues = await call('PATCH', `/listings/${id}`, 'seller', {
    price: 5000,
    categoryId: category,
    description: 'Solid walnut desk, drawer handle replaced.',
  });
  assert.equal(sameValues.status, 200, 'unchanged price and category may be resent');
  assert.equal(sameValues.data.status, 'approved');

  assert.equal((await call('DELETE', `/listings/${id}`, 'other')).status, 403);
  assert.equal((await call('DELETE', `/listings/${id}`, 'seller')).status, 200);
  assert.equal((await call('DELETE', `/listings/${id}`, 'seller')).status, 409);
  assert.deepEqual(await publiclyVisible(id), hidden, 'deleted');
  assert.equal((await call('DELETE', `/categories/${category}`, 'admin')).status, 409);

  assert.deepEqual(await db.collection('orders').findOne({ _id: order._id }), order);
  assert.ok(await db.collection('listings').findOne({ _id: order.listingId }), 'soft deleted');
});

test('creating a listing while its category is deleted never orphans it', async () => {
  for (let i = 0; i < 10; i++) {
    const category = await newCategory(`Race ${i}`);
    const [created, deleted] = await Promise.all([
      call('POST', '/listings', 'seller', listingBody(category)),
      call('DELETE', `/categories/${category}`, 'admin'),
    ]);
    const categoryOid = new ObjectId(category);
    const exists = await db.collection('categories').countDocuments({ _id: categoryOid });
    const attached = await db.collection('listings').countDocuments({ categoryId: categoryOid });
    assert.ok(attached === 0 || exists === 1, `orphan: ${created.status}/${deleted.status}`);
  }
});

test('image upload validation and removal permissions', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const form = (bytes: Buffer, type = 'image/png') => {
    const data = new FormData();
    data.append('images', new Blob([new Uint8Array(bytes)], { type }), 'photo.png');
    return data;
  };
  const post = (who: Who, body: FormData) => call('POST', '/uploads/listing-images', who, body);
  const remove = (who: Who, publicId: string) =>
    call('DELETE', `/uploads/${encodeURIComponent(publicId)}`, who);

  assert.equal((await post('buyer', form(png))).status, 403);
  assert.equal((await post('seller', form(Buffer.from('MZ not an image')))).status, 422);
  assert.equal((await post('seller', form(Buffer.from('%PDF-1.7')))).status, 422);
  assert.equal((await post('seller', form(Buffer.alloc(5 * 1024 * 1024 + 1)))).status, 413);

  const uploaded = await post('seller', form(png));
  assert.equal(uploaded.status, 201);
  const { publicId, url } = uploaded.data[0];
  assert.ok(publicId.startsWith(`grabit/listings/${users.seller._id}/`));

  assert.equal((await remove('other', publicId)).status, 403);
  assert.equal((await remove('buyer', publicId)).status, 403);

  const category = await newCategory('Fashion');
  const spare = imageUrl(`grabit/listings/${users.seller._id}/spare`);
  const id = await newListing(category, { images: [url, spare] });
  assert.equal((await remove('seller', publicId)).status, 409, 'still on a listing');

  const updated = await call('PATCH', `/listings/${id}`, 'seller', { images: [spare] });
  assert.deepEqual(updated.data.images, [spare]);
  await db.collection('orders').insertOne({
    listingId: new ObjectId(),
    listingSnapshot: { image: url },
  });
  assert.equal((await remove('seller', publicId)).status, 409, 'on an order record');
  assert.equal((await remove('admin', publicId)).status, 409, 'for admins too');

  const unused = (await post('seller', form(png))).data[0].publicId;
  assert.equal((await remove('seller', unused)).status, 200);
});
