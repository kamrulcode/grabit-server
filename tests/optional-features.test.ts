// Integration tests for the optional requirements: in-app notifications
// REST module, automated email notifications (SMTP stubbed), PDF
// invoice/receipt generation, and the paid seller promotion workflow
// with server-side payment verification.
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/optional-features.test.ts
//
// Settlement flows use transactions, so point this at a replica set.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, mock, test } from 'node:test';
import SSLCommerzPayment from 'sslcommerz-lts';
import nodemailer from 'nodemailer';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ObjectId, type Db } from 'mongodb';

const base = process.env.TEST_MONGODB_URI;
if (!base || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(base)) {
  throw new Error('Set TEST_MONGODB_URI to a local mongodb:// server');
}
const [host, params] = base.split('?') as [string, string?];
const uri = `${host.replace(/\/+$/, '').replace(/(mongodb:\/\/[^/]+).*/, '$1')}/grabit_opt_test_${process.pid}${params ? `?${params}` : ''}`;

const users = {
  admin: { _id: new ObjectId(), role: 'admin', name: 'Ada Admin', email: 'admin@example.test' },
  buyer: { _id: new ObjectId(), role: 'user', name: 'Bilal Buyer', email: 'buyer@example.test' },
  seller: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Sadia Seller', email: 'seller@example.test', businessName: 'Sadia Store' },
  otherSeller: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Other Seller', email: 'other@example.test' },
  applicant: { _id: new ObjectId(), role: 'user', name: 'Applicant User', email: 'applicant@example.test' },
};
type Who = keyof typeof users;
const tokens = {} as Record<Who, string>;

const categoryId = new ObjectId();
let db: Db;
let api: Server;
let auth: Server;
let apiUrl: string;
let disconnect: () => Promise<void>;
let envModule: typeof import('../src/config/env.js');

// --- Stubs ---------------------------------------------------------------------
const sentEmails: { to: string; subject: string; text: string }[] = [];
const initCalls: { tran_id: string; total_amount: number }[] = [];
let validateImpl: (valId: string) => Record<string, unknown> = () => ({ status: 'INVALID' });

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
    SSLCOMMERZ_STORE_PASSWORD: 'test-store-pass',
    SSLCOMMERZ_IS_LIVE: 'false',
    PAYMENT_SUCCESS_URL: 'http://localhost:5000/api/v1/payments/success',
    PAYMENT_FAIL_URL: 'http://localhost:5000/api/v1/payments/fail',
    PAYMENT_CANCEL_URL: 'http://localhost:5000/api/v1/payments/cancel',
    PAYMENT_IPN_URL: 'http://localhost:5000/api/v1/payments/ipn',
    SMTP_HOST: 'smtp.test.local',
    SMTP_PORT: '587',
    SMTP_USER: 'mailer@test.local',
    SMTP_PASS: 'test-smtp-pass',
    SMTP_FROM: 'Grabit <no-reply@test.local>',
  });

  mock.method(nodemailer, 'createTransport', (() => ({
    sendMail: async (opts: { to: string; subject: string; text: string }) => {
      sentEmails.push(opts);
      return { messageId: 'stub-1' };
    },
  })) as never);
  mock.method(SSLCommerzPayment.prototype, 'init', (async (data: any) => {
    initCalls.push({ tran_id: data.tran_id, total_amount: data.total_amount });
    return { GatewayPageURL: `https://sandbox.example/gw?tran=${data.tran_id}` };
  }) as never);
  mock.method(SSLCommerzPayment.prototype, 'validate', (async (data: { val_id: string }) =>
    validateImpl(data.val_id)) as never);

  const { default: app } = await import('../src/app.js');
  const dbModule = await import('../src/config/db.js');
  envModule = await import('../src/config/env.js');
  const { ensureNotificationIndexes } = await import('../src/modules/notifications/notification.service.js');
  const { ensurePromotionIndexes } = await import('../src/modules/promotions/promotion.service.js');
  const { ensureListingIndexes } = await import('../src/modules/listings/listing.service.js');
  const { ensureOrderIndexes } = await import('../src/modules/orders/order.service.js');
  const { ensurePaymentIndexes } = await import('../src/modules/payments/payment.service.js');
  const { ensureCategoryIndexes } = await import('../src/modules/categories/category.service.js');

  db = await dbModule.connectDb();
  disconnect = dbModule.disconnectDb;
  await Promise.all([
    ensureCategoryIndexes(),
    ensureListingIndexes(),
    ensureOrderIndexes(),
    ensurePaymentIndexes(),
    ensureNotificationIndexes(),
    ensurePromotionIndexes(),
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
    Object.entries(users).map(([, user]) => ({ ...user, isBanned: false })),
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

// --- Helpers -------------------------------------------------------------------
async function call(method: string, path: string, who?: Who, body?: unknown) {
  const headers: Record<string, string> = {};
  if (who) headers.Authorization = `Bearer ${tokens[who]}`;
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(apiUrl + path, init);
  const json: any = await res.json().catch(() => null);
  return { status: res.status, data: json?.data, meta: json?.meta, json };
}

async function rawGet(path: string, who?: Who) {
  const headers: Record<string, string> = {};
  if (who) headers.Authorization = `Bearer ${tokens[who]}`;
  return fetch(apiUrl + path, { headers });
}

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

const emailsTo = (email: string) => sentEmails.filter((m) => m.to === email);

// --- Notifications REST ----------------------------------------------------------
test('notifications REST: own list, unread count, mark read/read-all, ownership', async () => {
  const listing = await makeListing({ status: 'pending' });
  const approved = await call('PATCH', `/listings/${listing._id.toHexString()}/approve`, 'admin');
  assert.equal(approved.status, 200, JSON.stringify(approved.json));

  const list = await call('GET', '/notifications?limit=100', 'seller');
  assert.equal(list.status, 200);
  assert.ok(list.data.some((n: any) => n.type === 'listing_approved'));
  assert.ok(list.data.every((n: any) => n.title && n.message && n.createdAt));

  const unread = await call('GET', '/notifications/unread-count', 'seller');
  assert.equal(unread.data.count, unread.data.unreadCount);
  assert.ok(unread.data.count >= 1);

  // Another user cannot read or mutate this notification.
  const target = list.data.find((n: any) => n.type === 'listing_approved');
  assert.equal((await call('PATCH', `/notifications/${target._id}/read`, 'buyer')).status, 403);
  assert.equal((await call('PATCH', `/notifications/${new ObjectId().toHexString()}/read`, 'seller')).status, 404);
  const buyerList = await call('GET', '/notifications?limit=100', 'buyer');
  assert.ok(!buyerList.data.some((n: any) => n._id === target._id), 'not in buyer scope');

  const read = await call('PATCH', `/notifications/${target._id}/read`, 'seller');
  assert.equal(read.status, 200);
  assert.equal(read.data.isRead, true);
  const readAgain = await call('PATCH', `/notifications/${target._id}/read`, 'seller');
  assert.equal(readAgain.status, 200, 're-marking is idempotent');
  assert.equal(readAgain.data.isRead, true);

  const all = await call('PATCH', '/notifications/read-all', 'seller');
  assert.equal(all.status, 200);
  assert.equal(all.data.unreadCount, 0);
  assert.equal((await call('GET', '/notifications/unread-count', 'seller')).data.count, 0);

  assert.equal((await call('GET', '/notifications')).status, 401);
  assert.equal((await call('PATCH', '/notifications/read-all')).status, 401);
});

// --- Email notifications ---------------------------------------------------------
test('emails fire for listing approval/rejection and seller-application decisions', async () => {
  sentEmails.length = 0;
  const listing = await makeListing({ status: 'pending', title: 'Email probe gadget' });
  await call('PATCH', `/listings/${listing._id.toHexString()}/approve`, 'admin');
  const approvalMail = emailsTo('seller@example.test').find((m) => m.subject.includes('approved'));
  assert.ok(approvalMail, 'approval email sent to seller');
  assert.match(approvalMail.text, /Email probe gadget/);

  const listing2 = await makeListing({ status: 'pending', title: 'Reject probe gadget' });
  await call('PATCH', `/listings/${listing2._id.toHexString()}/reject`, 'admin', { reason: 'Photos are too blurry to verify' });
  assert.ok(emailsTo('seller@example.test').some((m) => m.subject.includes('rejected') && m.text.includes('too blurry')));

  // Seller application approve + reject.
  const application = {
    _id: new ObjectId(),
    userId: users.applicant._id,
    businessName: 'Applicant Co',
    businessDescription: 'We sell quality used goods',
    nidOrDocument: 'https://example.test/nid.pdf',
    status: 'pending',
    source: 'upgrade',
    createdAt: new Date(),
  };
  await db.collection('sellerApplications').insertOne(application);
  const approvedApp = await call('PATCH', `/seller-applications/${application._id.toHexString()}/approve`, 'admin');
  assert.equal(approvedApp.status, 200, JSON.stringify(approvedApp.json));
  assert.ok(emailsTo('applicant@example.test').some((m) => m.subject.includes('approved')));

  const application2 = {
    _id: new ObjectId(),
    userId: users.applicant._id,
    businessName: 'Applicant Co',
    businessDescription: 'We sell quality used goods',
    nidOrDocument: 'https://example.test/nid.pdf',
    status: 'pending',
    source: 'upgrade',
    createdAt: new Date(),
  };
  await db.collection('sellerApplications').insertOne(application2);
  const rejectedApp = await call('PATCH', `/seller-applications/${application2._id.toHexString()}/reject`, 'admin', { reason: 'Business details look incomplete' });
  assert.equal(rejectedApp.status, 200, JSON.stringify(rejectedApp.json));
  assert.ok(emailsTo('applicant@example.test').some((m) => m.subject.includes('rejected')));

  // No credentials or SMTP internals leak into API responses.
  const after = await call('GET', '/notifications?limit=5', 'seller');
  assert.ok(!JSON.stringify(after.json).includes('test-smtp-pass'));
});

test('email is best-effort: unconfigured SMTP never breaks the main flow', async () => {
  const original = (envModule.env as any).SMTP_HOST;
  (envModule.env as any).SMTP_HOST = undefined;
  try {
    const listing = await makeListing({ status: 'pending' });
    const res = await call('PATCH', `/listings/${listing._id.toHexString()}/approve`, 'admin');
    assert.equal(res.status, 200, 'approval succeeds without SMTP');
    assert.equal(res.data.status, 'approved');
  } finally {
    (envModule.env as any).SMTP_HOST = original;
  }
});

// --- Paid order flow shared by PDF + email tests ----------------------------------
async function paidOrder() {
  const listing = await makeListing({ price: 285_000 });
  const orderRes = await call('POST', '/orders', 'buyer', {
    listingId: listing._id.toHexString(),
    shippingAddress: {
      fullName: 'Bilal Buyer',
      phone: '+8801711000000',
      addressLine: 'House 12, Road 5, Dhanmondi',
      city: 'Dhaka',
      postcode: '1205',
    },
  });
  assert.equal(orderRes.status, 201, JSON.stringify(orderRes.json));
  const order = orderRes.data;
  const init = await call('POST', '/payments/init', 'buyer', { orderId: order._id });
  assert.equal(init.status, 200, JSON.stringify(init.json));
  const tranId = init.data.transactionId;
  validateImpl = () => ({
    status: 'VALID',
    tran_id: tranId,
    amount: '2850.00',
    currency: 'BDT',
    bank_tran_id: 'BANK-ORDER-1',
  });
  const callbackRes = await fetch(`${apiUrl}/payments/success`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ tran_id: tranId, val_id: 'VAL-ORDER' }),
  });
  assert.equal(callbackRes.status, 200);
  return { order, listing, tranId };
}

test('payment success emails: buyer confirmation + seller order placed', async () => {
  sentEmails.length = 0;
  const { order } = await paidOrder();
  const buyerMail = emailsTo('buyer@example.test').find((m) => m.subject.includes('Payment successful'));
  assert.ok(buyerMail, 'buyer payment-success/confirmation email');
  assert.match(buyerMail.subject, /confirmed/);
  assert.match(buyerMail.text, new RegExp(order._id));

  const sellerMail = emailsTo('seller@example.test').find((m) => m.subject.includes('New Grabit order'));
  assert.ok(sellerMail, 'seller order-placed email');
});

test('PDF invoice: pdf bytes for paid orders only, guarded by ownership', async () => {
  const { order, tranId } = await paidOrder();

  const pdfRes = await rawGet(`/payments/receipt/${order._id}?format=pdf`, 'buyer');
  assert.equal(pdfRes.status, 200);
  assert.match(pdfRes.headers.get('content-type') ?? '', /application\/pdf/);
  assert.match(pdfRes.headers.get('content-disposition') ?? '', /invoice-/);
  const bytes = Buffer.from(await pdfRes.arrayBuffer());
  const text = bytes.toString('latin1');
  assert.ok(text.startsWith('%PDF-'), 'real PDF header');
  assert.ok(text.includes('INVOICE'));
  assert.ok(text.includes(tranId), 'transaction id printed on invoice');
  assert.ok(text.includes('BDT 2,850'), 'amount printed on invoice');
  assert.match(text, /Bilal Buyer/);

  const suffixRes = await rawGet(`/payments/receipt/${order._id}/pdf`, 'admin');
  assert.equal(suffixRes.status, 200);
  assert.match(((await suffixRes.text())), /^%PDF-/);

  // JSON receipt still works.
  const json = await call('GET', `/payments/receipt/${order._id}`, 'buyer');
  assert.equal(json.status, 200);
  assert.equal(json.data.transactionId, tranId);

  // Unpaid order: 409 in both formats. Stranger: 403.
  const listing = await makeListing();
  const unpaidOrder = await call('POST', '/orders', 'buyer', {
    listingId: listing._id.toHexString(),
    shippingAddress: {
      fullName: 'Bilal Buyer',
      phone: '+8801711000000',
      addressLine: 'House 12, Road 5, Dhanmondi',
      city: 'Dhaka',
      postcode: '1205',
    },
  });
  const unpaidPdf = await rawGet(`/payments/receipt/${unpaidOrder.data._id}?format=pdf`, 'buyer');
  assert.equal(unpaidPdf.status, 409);
  assert.equal((await call('GET', `/payments/receipt/${order._id}`, 'otherSeller')).status, 403);
  assert.equal((await rawGet(`/payments/receipt/${order._id}?format=pdf`)).status, 401);
});

// --- Promotions ---------------------------------------------------------------------
test('promotion workflow: server-priced session, verified settlement features listing', async () => {
  const listing = await makeListing({ title: 'Promotable phone' });
  initCalls.length = 0;

  // Guards.
  assert.equal((await call('POST', '/promotions', 'buyer', { listingId: listing._id.toHexString(), days: 7 })).status, 403, 'buyer cannot promote');
  assert.equal((await call('POST', '/promotions', 'otherSeller', { listingId: listing._id.toHexString(), days: 7 })).status, 403, 'not owner');
  assert.equal((await call('POST', '/promotions', 'seller', { listingId: new ObjectId().toHexString(), days: 7 })).status, 404);
  assert.equal((await call('POST', '/promotions', 'seller', { listingId: listing._id.toHexString(), days: 14 })).status, 422, 'unknown plan');
  const pending = await makeListing({ status: 'pending' });
  assert.equal((await call('POST', '/promotions', 'seller', { listingId: pending._id.toHexString(), days: 7 })).status, 409, 'pending cannot promote');

  // Tampered amount in body is ignored — plan price from the server wins.
  const created = await call('POST', '/promotions', 'seller', { listingId: listing._id.toHexString(), days: 7, amount: 1 });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.data.amount, 49_900);
  assert.equal(created.data.amountFormatted, '৳ 499');
  assert.equal(created.data.days, 7);
  assert.ok(created.data.gatewayUrl.includes(created.data.transactionId));
  assert.equal(initCalls[0].total_amount, 499, 'gateway charged the plan price');
  assert.equal(created.data.expiresAt, null, 'not featured until paid');

  // Amount mismatch on callback: not featured.
  const tranId = created.data.transactionId;
  validateImpl = () => ({ status: 'VALID', tran_id: tranId, amount: '1.00', currency: 'BDT' });
  const mismatch = await fetch(`${apiUrl}/payments/success`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ tran_id: tranId, val_id: 'VAL-PROMO-BAD' }),
  });
  assert.equal(mismatch.status, 409);
  let stored = await db.collection('listings').findOne({ _id: listing._id });
  assert.equal(stored?.isFeatured, false, 'mismatch does not feature');

  // Fresh promotion, correct amount: settles and features.
  const second = await call('POST', `/listings/${listing._id.toHexString()}/promote`, 'seller', { days: '7d' });
  assert.equal(second.status, 201, JSON.stringify(second.json));
  const tran2 = second.data.transactionId;
  validateImpl = () => ({ status: 'VALID', tran_id: tran2, amount: '499.00', currency: 'BDT', bank_tran_id: 'BANK-PROMO-1' });
  assert.equal((await call('GET', `/promotions/${second.data._id}`, 'seller')).data.status, 'pending');
  const settle = await fetch(`${apiUrl}/payments/success`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ tran_id: tran2, val_id: 'VAL-PROMO-OK' }),
  });
  assert.equal(settle.status, 200);
  const settleJson: any = await settle.json();
  assert.equal(settleJson.data.paymentStatus, 'paid');
  assert.equal(settleJson.data.promotionId, second.data._id);

  stored = await db.collection('listings').findOne({ _id: listing._id });
  assert.equal(stored?.isFeatured, true);
  assert.ok(stored?.featuredUntil instanceof Date);
  const daysOut = (stored.featuredUntil.getTime() - Date.now()) / 86_400_000;
  assert.ok(daysOut > 6.9 && daysOut <= 7.01, `featured ~7 days (${daysOut})`);

  // Replay is idempotent: exactly one paid promotion payment.
  const replay = await fetch(`${apiUrl}/payments/success`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ tran_id: tran2, val_id: 'VAL-PROMO-OK' }),
  });
  assert.equal(replay.status, 200);
  const paidRows = await db.collection('payments').countDocuments({ type: 'promotion', transactionId: tran2, status: 'paid' });
  assert.equal(paidRows, 1);

  // Public browse featured reflects the active promotion…
  const featured = await call('GET', '/listings?isFeatured=true&limit=100');
  assert.ok(featured.data.some((l: any) => l._id === listing._id.toHexString() && l.isFeatured === true));

  // …and after expiry it drops out of featured results and reads unfeatured.
  await db.collection('listings').updateOne(
    { _id: listing._id },
    { $set: { featuredUntil: new Date(Date.now() - 1000) } },
  );
  const afterExpiry = await call('GET', '/listings?isFeatured=true&limit=100');
  assert.ok(!afterExpiry.data.some((l: any) => l._id === listing._id.toHexString()));
  const detail = await call('GET', `/listings/${listing._id.toHexString()}`);
  assert.equal(detail.data.isFeatured, false);

  // My promotions list is owner-scoped.
  const mine = await call('GET', '/promotions/my?limit=100', 'seller');
  assert.ok(mine.data.some((p: any) => p._id === second.data._id && p.status === 'paid'));
  assert.equal((await call('GET', `/promotions/${second.data._id}`, 'otherSeller')).status, 403);
});

test('promotion featured cap: the 13th active featuring is refused', async () => {
  const now = new Date();
  const fillers = Array.from({ length: 12 }, () => ({
    _id: new ObjectId(),
    title: 'Cap filler',
    description: 'Filler listing for the featured cap',
    images: [],
    price: 10_000,
    categoryId,
    condition: 'used',
    location: 'Dhaka',
    sellerId: users.seller._id,
    status: 'approved',
    isFeatured: true,
    views: 0,
    isDeleted: false,
    createdAt: now,
    updatedAt: now,
  }));
  await db.collection('listings').insertMany(fillers);

  const target = await makeListing();
  const res = await call('POST', '/promotions', 'seller', { listingId: target._id.toHexString(), days: 30 });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.match(res.json.message, /limit/i);

  // Cleanup so later assertions about featured browse stay stable.
  await db.collection('listings').deleteMany({ _id: { $in: fillers.map((f) => f._id) } });
});
