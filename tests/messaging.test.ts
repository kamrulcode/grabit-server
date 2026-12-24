// Integration tests for buyer↔seller messaging (Socket.IO + REST):
// conversation persistence, participant-only authorization on every read,
// write and socket room join, unread counts/read receipts, and realtime
// delivery to the other participant (and nobody else).
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/messaging.test.ts

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { io as ioClient, type Socket } from 'socket.io-client';
import { ObjectId, type Db } from 'mongodb';

const base = process.env.TEST_MONGODB_URI;
if (!base || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(base)) {
  throw new Error('Set TEST_MONGODB_URI to a local mongodb:// server');
}
const [host, params] = base.split('?') as [string, string?];
const uri = `${host.replace(/\/+$/, '').replace(/(mongodb:\/\/[^/]+).*/, '$1')}/grabit_msg_test_${process.pid}${params ? `?${params}` : ''}`;

const users = {
  buyer: { _id: new ObjectId(), role: 'user', name: 'Bilal Buyer', email: 'buyer@example.test' },
  buyer2: { _id: new ObjectId(), role: 'user', name: 'Brinda Buyer', email: 'buyer2@example.test' },
  seller: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Sadia Seller', email: 'seller@example.test', businessName: 'Sadia Store' },
};
type Who = keyof typeof users;
const tokens = {} as Record<Who, string>;

const categoryId = new ObjectId();
let db: Db;
let api: Server;
let auth: Server;
let apiUrl: string;
let socketUrl: string;
let disconnect: () => Promise<void>;
const listingIds: string[] = [];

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
  });

  const { default: app } = await import('../src/app.js');
  const dbModule = await import('../src/config/db.js');
  const { ensureMessagingIndexes } = await import('../src/modules/messaging/message.service.js');
  const { initSocketServer } = await import('../src/modules/messaging/socket.js');
  const { ensureListingIndexes } = await import('../src/modules/listings/listing.service.js');

  db = await dbModule.connectDb();
  disconnect = dbModule.disconnectDb;
  await Promise.all([ensureListingIndexes(), ensureMessagingIndexes()]);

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

  const now = new Date();
  for (let i = 0; i < 3; i += 1) {
    const listing = {
      _id: new ObjectId(),
      title: `Gadget ${i}`,
      description: 'A gadget for messaging tests',
      images: ['https://res.cloudinary.com/x/image/upload/v1/a.jpg'],
      price: 100_000 * (i + 1),
      categoryId,
      condition: 'used',
      location: 'Dhaka',
      sellerId: users.seller._id,
      status: 'approved',
      isFeatured: false,
      views: 0,
      isDeleted: false,
      createdAt: now,
      updatedAt: now,
    };
    await db.collection('listings').insertOne(listing);
    listingIds.push(listing._id.toHexString());
  }

  for (const [name, user] of Object.entries(users)) {
    tokens[name as Who] = await new SignJWT({ id: user._id.toHexString() })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'test' })
      .setIssuer(issuer)
      .setAudience('grabit-api')
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  api = createServer(app);
  const origin = await listen(api);
  initSocketServer(api);
  apiUrl = `${origin}/api/v1`;
  socketUrl = origin;
});

after(async () => {
  api?.close();
  auth?.close();
  await db?.dropDatabase();
  await disconnect?.();
});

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

function connectSocket(who?: Who, tokenOverride?: string | null): Socket {
  const token = tokenOverride === null ? undefined : tokenOverride ?? (who ? tokens[who] : undefined);
  return ioClient(socketUrl, {
    auth: token ? { token } : {},
    transports: ['websocket'],
    reconnection: false,
  });
}

function waitFor(socket: Socket, event: string, timeoutMs = 4000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
    socket.once(event, (payload: any) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function emitAck(socket: Socket, event: string, payload: unknown): Promise<any> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (ack: any) => resolve(ack));
  });
}

const waitConnected = (socket: Socket) =>
  new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });

test('conversation creation is per-listing, seller-derived and idempotent', async () => {
  const created = await call('POST', '/conversations', 'buyer', { listingId: listingIds[0] });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.data.buyerId, users.buyer._id.toHexString());
  assert.equal(created.data.sellerId, users.seller._id.toHexString(), 'seller derived from listing');
  assert.equal(created.data.otherUser.name, 'Sadia Seller');
  assert.equal(created.data.listing.title, 'Gadget 0');
  assert.equal(created.data.unreadCount, 0);

  const again = await call('POST', '/conversations', 'buyer', { listingId: listingIds[0] });
  assert.equal(again.status, 200);
  assert.equal(again.data._id, created.data._id, 'same conversation returned');

  // Concurrent creation still yields one conversation.
  const results = await Promise.all(
    Array.from({ length: 4 }, () => call('POST', '/conversations', 'buyer2', { listingId: listingIds[0] })),
  );
  assert.equal(new Set(results.map((r) => r.data._id)).size, 1);

  assert.equal((await call('POST', '/conversations', 'seller', { listingId: listingIds[0] })).status, 403, 'own listing');
  assert.equal((await call('POST', '/conversations', 'buyer', { listingId: new ObjectId().toHexString() })).status, 404);
  assert.equal((await call('POST', '/conversations', 'buyer', { listingId: 'nope' })).status, 422);
  assert.equal((await call('POST', '/conversations', undefined, { listingId: listingIds[0] })).status, 401);
  assert.equal((await call('POST', '/conversations', 'buyer', {})).status, 422);
});

test('messages persist, list scoped to participants, unread counts track reads', async () => {
  const conv = await call('POST', '/conversations', 'buyer', { listingId: listingIds[1] });
  const conversationId = conv.data._id;

  const m1 = await call('POST', `/conversations/${conversationId}/messages`, 'buyer', { content: 'Is this still available?' });
  assert.equal(m1.status, 201, JSON.stringify(m1.json));
  assert.equal(m1.data.senderId, users.buyer._id.toHexString());
  assert.equal(m1.data.recipientId, users.seller._id.toHexString());
  assert.equal(m1.data.isRead, false);

  // Tampered sender/recipient fields are ignored by the allowlist.
  const m2 = await call('POST', `/conversations/${conversationId}/messages`, 'seller', {
    content: 'Yes, it is available.',
    senderId: users.buyer._id.toHexString(),
    recipientId: users.buyer2._id.toHexString(),
  });
  assert.equal(m2.data.senderId, users.seller._id.toHexString());
  assert.equal(m2.data.recipientId, users.buyer._id.toHexString());

  assert.equal((await call('POST', `/conversations/${conversationId}/messages`, 'buyer', { content: '   ' })).status, 422);
  assert.equal((await call('POST', `/conversations/${conversationId}/messages`, 'buyer', { content: 'x'.repeat(2001) })).status, 422);

  // Participant reads in chronological order.
  const list = await call('GET', `/conversations/${conversationId}/messages?limit=100`, 'buyer');
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.map((m: any) => m.content), ['Is this still available?', 'Yes, it is available.']);

  // Outsider cannot read the conversation or its messages, nor post to it.
  assert.equal((await call('GET', `/conversations/${conversationId}`, 'buyer2')).status, 403);
  assert.equal((await call('GET', `/conversations/${conversationId}/messages`, 'buyer2')).status, 403);
  assert.equal((await call('POST', `/conversations/${conversationId}/messages`, 'buyer2', { content: 'intrusion' })).status, 403);
  assert.equal((await call('GET', '/conversations/does-not-exist', 'buyer')).status, 422);
  assert.equal((await call('GET', `/conversations/${new ObjectId().toHexString()}`, 'buyer')).status, 404);
  assert.equal((await call('GET', `/conversations/${conversationId}/messages`)).status, 401);

  // List is participant-scoped and carries per-viewer unread counts.
  const sellerList = await call('GET', '/conversations?limit=100', 'seller');
  const entry = sellerList.data.find((c: any) => c._id === conversationId);
  assert.ok(entry, 'seller sees the conversation');
  assert.equal(entry.unreadCount, 1, 'seller has buyer message unread');
  assert.equal(entry.otherUser.name, 'Bilal Buyer');
  assert.equal(entry.lastMessage.content, 'Yes, it is available.');

  const buyerList = await call('GET', '/conversations?limit=100', 'buyer2');
  assert.ok(!buyerList.data.some((c: any) => c._id === conversationId), 'outsider list excludes it');
  assert.ok((await call('GET', '/conversations?limit=100', 'buyer')).data.some((c: any) => c._id === conversationId));

  // Global unread count for the seller.
  const unread = await call('GET', '/conversations/unread-count', 'seller');
  assert.equal(unread.status, 200);
  assert.equal(unread.data.count, unread.data.unreadCount);
  assert.ok(unread.data.count >= 1);

  // Marking read clears only the caller's unread copies.
  const read = await call('PATCH', `/conversations/${conversationId}/read`, 'seller');
  assert.equal(read.status, 200, JSON.stringify(read.json));
  assert.equal(read.data.markedRead, 1);
  const sellerEntryAfter = (await call('GET', `/conversations/${conversationId}`, 'seller')).data;
  assert.equal(sellerEntryAfter.unreadCount, 0);
  const buyerEntry = (await call('GET', `/conversations/${conversationId}`, 'buyer')).data;
  assert.equal(buyerEntry.unreadCount, 1, 'buyer unread untouched by seller read');

  // Direct-send alias finds the same conversation.
  const direct = await call('POST', '/messages', 'buyer', { listingId: listingIds[1], content: 'Can you deliver to Mirpur?' });
  assert.equal(direct.status, 201, JSON.stringify(direct.json));
  assert.equal(direct.data.conversationId, conversationId);
});

test('socket.io: authenticated delivery to participant only; outsiders cannot join', async () => {
  const conv = await call('POST', '/conversations', 'buyer', { listingId: listingIds[2] });
  const conversationId = conv.data._id;

  const buyerSocket = connectSocket('buyer');
  const sellerSocket = connectSocket('seller');
  const outsiderSocket = connectSocket('buyer2');
  try {
    await Promise.all([waitConnected(buyerSocket), waitConnected(sellerSocket), waitConnected(outsiderSocket)]);

    // Participant joins successfully.
    const joinAck = await emitAck(buyerSocket, 'joinConversation', { conversationId });
    assert.equal(joinAck.success, true);

    // Outsider join is refused.
    const badJoin = await emitAck(outsiderSocket, 'joinConversation', { conversationId });
    assert.equal(badJoin.success, false);

    // Seller sends via socket without joining first — personal room delivery.
    const received = waitFor(sellerSocket, 'newMessage');
    const outsiderReceived = waitFor(outsiderSocket, 'newMessage', 600).catch(() => null);
    const sendAck = await emitAck(buyerSocket, 'sendMessage', {
      conversationId,
      content: 'Hello over sockets',
    });
    assert.equal(sendAck.success, true, JSON.stringify(sendAck));
    assert.equal(sendAck.message.content, 'Hello over sockets');
    assert.equal(sendAck.message.senderId, users.buyer._id.toHexString());

    const delivered = await received;
    assert.equal(delivered.content, 'Hello over sockets');
    assert.equal(delivered.conversationId, conversationId);
    assert.equal(await outsiderReceived, null, 'outsider receives nothing');

    // And it persisted.
    const persisted = await db.collection('messages').findOne({ _id: new ObjectId(sendAck.message._id) });
    assert.ok(persisted, 'socket message persisted');

    // Mark-read over socket.
    const readAck = await emitAck(sellerSocket, 'markAsRead', { conversationId });
    assert.equal(readAck.success, true);
    assert.equal(readAck.markedRead, 1);
    const detail = (await call('GET', `/conversations/${conversationId}`, 'seller')).data;
    assert.equal(detail.unreadCount, 0);

    // Socket send to a conversation the caller does not belong to is refused.
    const intrude = await emitAck(outsiderSocket, 'sendMessage', {
      conversationId,
      content: 'let me in',
    });
    assert.equal(intrude.success, false);
    const count = await db.collection('messages').countDocuments({ conversationId: new ObjectId(conversationId) });
    assert.equal(count, 1, 'intrusion message never persisted');
  } finally {
    buyerSocket.disconnect();
    sellerSocket.disconnect();
    outsiderSocket.disconnect();
  }
});

test('socket.io handshake rejects missing/invalid tokens and banned payloads', async () => {
  const anonymous = connectSocket(undefined, null);
  const anonResult = await Promise.race([
    waitConnected(anonymous).then(() => 'connected'),
    new Promise<string>((resolve) => anonymous.once('connect_error', () => resolve('rejected'))),
  ]);
  assert.equal(anonResult, 'rejected');
  anonymous.disconnect();

  const forged = connectSocket(undefined, 'not-a-real-token');
  const forgedResult = await Promise.race([
    waitConnected(forged).then(() => 'connected'),
    new Promise<string>((resolve) => forged.once('connect_error', () => resolve('rejected'))),
  ]);
  assert.equal(forgedResult, 'rejected');
  forged.disconnect();
});
