// Integration tests for the AI shopping assistant (docs/08 §13, docs/12):
// deterministic constraint extraction, grounded retrieval of APPROVED
// listings only, safe context (no contacts/financial data reaches the
// model), real documents returned as cards, graceful Gemini failure
// handling, rate limiting, and backend-only key handling. The Gemini
// HTTP API is stubbed at global fetch; everything else is real.
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/ai-assistant.test.ts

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
const uri = `${host.replace(/\/+$/, '').replace(/(mongodb:\/\/[^/]+).*/, '$1')}/grabit_ai_test_${process.pid}${params ? `?${params}` : ''}`;

const users = {
  admin: { _id: new ObjectId(), role: 'admin', name: 'Ada Admin', email: 'admin@example.test' },
  buyer: { _id: new ObjectId(), role: 'user', name: 'Bilal Buyer', email: 'buyer@example.test' },
  buyer2: { _id: new ObjectId(), role: 'user', name: 'Brinda Buyer', email: 'buyer2@example.test' },
  seller: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Sadia Seller', email: 'seller@example.test', phone: '+8801711111111', ratingAvg: 4.6, ratingCount: 12 },
  otherSeller: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Other Seller', email: 'other@example.test' },
  bannedSeller: { _id: new ObjectId(), role: 'seller', sellerStatus: 'approved', name: 'Banned Seller', email: 'banned@example.test', isBanned: true },
};
type Who = keyof typeof users;
const tokens = {} as Record<Who, string>;

const electronicsId = new ObjectId();
const furnitureId = new ObjectId();

let db: Db;
let api: Server;
let auth: Server;
let apiUrl: string;
let disconnect: () => Promise<void>;
let envModule: typeof import('../src/config/env.js');

// --- Gemini stub ---------------------------------------------------------------
type GeminiMode =
  | 'ok' | 'http500' | 'overloaded' | 'auth' | 'badkey' | 'retired'
  | 'quota' | 'timeout' | 'network' | 'safety' | 'empty';
let geminiMode: GeminiMode = 'ok';
let geminiCalls = 0;
let lastGeminiBody: any = null;
const realFetch = globalThis.fetch;

function geminiResponse(body: any): Response {
  geminiCalls += 1;
  lastGeminiBody = body;
  if (geminiMode === 'http500') {
    return new Response('upstream exploded', { status: 500 });
  }
  if (geminiMode === 'auth') {
    return new Response(JSON.stringify({ error: { message: 'API key not valid. key=SECRETLEAK' } }), { status: 403 });
  }
  if (geminiMode === 'overloaded') {
    return new Response(JSON.stringify({ error: { status: 'UNAVAILABLE', message: 'high demand' } }), { status: 503 });
  }
  if (geminiMode === 'badkey') {
    return new Response(
      JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } }),
      { status: 400 },
    );
  }
  if (geminiMode === 'retired') {
    return new Response(
      JSON.stringify({ error: { status: 'NOT_FOUND', message: 'This model is no longer available to new users. key=test-gemini-key' } }),
      { status: 404 },
    );
  }
  if (geminiMode === 'quota') {
    return new Response(
      JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded', details: [{ retryDelay: '34s' }] } }),
      { status: 429 },
    );
  }
  if (geminiMode === 'network') {
    return Promise.reject(
      Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }),
    ) as never;
  }
  if (geminiMode === 'timeout') {
    return Promise.reject(
      Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }),
    ) as never;
  }
  if (geminiMode === 'safety') {
    return new Response(
      JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (geminiMode === 'empty') {
    return new Response(JSON.stringify({ candidates: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: { parts: [{ text: 'Stubbed assistant reply grounded in the context.' }] },
          finishReason: 'STOP',
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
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
    GEMINI_API_KEY: 'test-gemini-key',
  });

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('generativelanguage.googleapis.com')) {
      let parsed: any = null;
      try {
        parsed = JSON.parse(init?.body ?? 'null');
      } catch {
        parsed = null;
      }
      return geminiResponse(parsed);
    }
    return realFetch(input, init);
  }) as typeof fetch;

  const { default: app } = await import('../src/app.js');
  const dbModule = await import('../src/config/db.js');
  envModule = await import('../src/config/env.js');
  db = await dbModule.connectDb();
  disconnect = dbModule.disconnectDb;

  await db.collection('categories').insertMany([
    { _id: electronicsId, name: 'Electronics', slug: 'electronics', isActive: true, createdAt: new Date(), updatedAt: new Date() },
    { _id: furnitureId, name: 'Furniture', slug: 'furniture', isActive: true, createdAt: new Date(), updatedAt: new Date() },
  ]);
  await db.collection('users').insertMany(
    Object.entries(users).map(([name, user]) => ({
      ...user,
      isBanned: (user as any).isBanned ?? false,
    })),
  );

  const now = new Date();
  const listing = (extra: Record<string, unknown>) => ({
    _id: new ObjectId(),
    title: 'Item',
    description: 'Plain description without stray keywords',
    images: ['https://res.cloudinary.com/x/image/upload/v1/a.jpg'],
    price: 100_000,
    categoryId: electronicsId,
    condition: 'used',
    location: 'Dhaka',
    sellerId: users.seller._id,
    status: 'approved',
    isFeatured: false,
    views: 0,
    isDeleted: false,
    createdAt: now,
    updatedAt: now,
    ...extra,
  });
  await db.collection('listings').insertMany([
    listing({ title: 'iPhone 12 128GB excellent', description: 'Battery health 89 percent with original box', price: 2_850_000, condition: 'used', location: 'Dhanmondi, Dhaka', views: 300 }),
    listing({ title: 'iPhone 11 64GB', description: 'Well kept phone, charger included', price: 1_800_000, condition: 'like-new', location: 'Chattogram', views: 100 }),
    listing({ title: 'Pending iPhone 13', description: 'Must never surface anywhere', price: 2_500_000, condition: 'used', location: 'Dhaka', status: 'pending' }),
    listing({ title: 'Deleted iPhone 12 Pro', description: 'Must never surface anywhere', price: 3_000_000, condition: 'used', location: 'Dhaka', isDeleted: true }),
    listing({ title: 'Walnut desk', description: 'Solid walnut desk with two drawers', price: 500_000, condition: 'used', location: 'Dhaka', categoryId: furnitureId }),
    listing({ title: 'Gaming laptop beast', description: 'Highend gaming hardware inside', price: 4_500_000, condition: 'used', location: 'Dhaka' }),
    listing({ title: 'Banned seller iPhone', description: 'Must never surface anywhere', price: 900_000, condition: 'used', location: 'Dhaka', sellerId: users.bannedSeller._id }),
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
  globalThis.fetch = realFetch;
  api?.close();
  auth?.close();
  await db?.dropDatabase();
  await disconnect?.();
});

async function chat(message: string, who?: Who, history?: unknown[]) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (who) headers.Authorization = `Bearer ${tokens[who]}`;
  const res = await realFetch(`${apiUrl}/ai/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify(history ? { message, history } : { message }),
  });
  const json: any = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, data: json?.data, json };
}

function systemText(): string {
  return lastGeminiBody?.systemInstruction?.parts?.map((p: any) => p.text).join('\n') ?? '';
}

test('grounded happy path: extraction, retrieval, safe context, real cards', async () => {
  geminiMode = 'ok';
  geminiCalls = 0;
  const res = await chat('I need a used iPhone under 30,000 BDT in Dhaka', 'buyer');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.data.reply, 'Stubbed assistant reply grounded in the context.');
  // Only the used, in-budget, Dhaka iPhone 12 matches.
  assert.equal(res.data.suggestedListings.length, 1);
  const [card] = res.data.suggestedListings;
  assert.equal(card.title, 'iPhone 12 128GB excellent');
  assert.equal(card.price, 2_850_000, 'price is the real DB figure');
  assert.equal(card.priceFormatted, '৳ 28,500');
  assert.equal(card.category.slug, 'electronics');
  assert.equal(card.sellerRating, 4.6);
  assert.equal(res.data.suggestedCategories[0].slug, 'electronics');

  // The model saw the grounded context — and nothing unsafe.
  const sys = systemText();
  assert.ok(sys.includes('iPhone 12 128GB'), 'real listing in context');
  assert.ok(sys.includes('৳ 28,500'), 'real price in context');
  assert.ok(sys.includes('Dhanmondi, Dhaka'));
  assert.ok(!sys.includes('Pending iPhone'), 'pending listing never in context');
  assert.ok(!sys.includes('Deleted iPhone'), 'deleted listing never in context');
  assert.ok(!sys.includes('seller@example.test'), 'no seller email to the model');
  assert.ok(!sys.includes('+8801711111111'), 'no seller phone to the model');
  assert.ok(!sys.includes(users.seller._id.toHexString()), 'no seller id to the model');
  assert.ok(!sys.includes('gatewayResponse'), 'no internal fields');
  // Generation config per docs/12 §5.
  assert.equal(lastGeminiBody.generationConfig.temperature, 0.3);
  assert.equal(lastGeminiBody.generationConfig.maxOutputTokens, 1024);
  const contents = lastGeminiBody.contents;
  assert.equal(contents[contents.length - 1].parts[0].text, 'I need a used iPhone under 30,000 BDT in Dhaka');
});

test('pending, deleted and banned-seller listings never surface', async () => {
  const res = await chat('iPhone', 'buyer');
  assert.equal(res.status, 200);
  const titles = res.data.suggestedListings.map((l: any) => l.title);
  assert.deepEqual(titles.sort(), ['iPhone 11 64GB', 'iPhone 12 128GB excellent']);
});

test('no matches: honest empty context, zero cards, category suggestions', async () => {
  const res = await chat('gaming laptop under 15,000 taka', 'buyer');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.data.suggestedListings, []);
  assert.ok(systemText().includes('NO MATCHING LISTINGS'));
  assert.ok(res.data.suggestedCategories.length >= 1, 'category chips still suggested');
});

test('price range, k-suffix, cheapest sorting and condition extraction', async () => {
  const ranged = await chat('iPhone between 20,000 and 30,000 taka', 'buyer2');
  assert.equal(ranged.status, 200, JSON.stringify(ranged.json));
  assert.deepEqual(ranged.data.suggestedListings.map((l: any) => l.title), ['iPhone 12 128GB excellent']);

  const cheap = await chat('show me the cheapest iphone', 'buyer2');
  assert.equal(cheap.status, 200);
  assert.equal(cheap.data.suggestedListings[0].title, 'iPhone 11 64GB', 'price-asc sort applied');

  const kSuffix = await chat('used iphone under 30k', 'buyer2');
  assert.equal(kSuffix.status, 200);
  assert.ok(kSuffix.data.suggestedListings.some((l: any) => l.title.includes('iPhone 12')));
  assert.ok(!kSuffix.data.suggestedListings.some((l: any) => l.title.includes('iPhone 11')), 'like-new excluded by used condition');
});

test('platform FAQ goes through the prompt facts with no invented listings', async () => {
  const res = await chat('How do I start selling on Grabit?', 'buyer');
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.suggestedListings, []);
  assert.ok(systemText().includes('Become a Seller'), 'platform facts reach the model');
  assert.ok(systemText().includes('NO MATCHING LISTINGS'));
});

test('validation: message length and history caps are 422', async () => {
  assert.equal((await chat('x'.repeat(501), 'buyer')).status, 422);
  assert.equal((await chat('   ', 'buyer')).status, 422);
  assert.equal(
    (await chat('hello there friend', 'buyer', Array.from({ length: 11 }, () => ({ role: 'user', content: 'hi there' })))).status,
    422,
  );
  assert.equal(
    (await chat('hello there friend', 'buyer', [{ role: 'user', content: 'y'.repeat(501) }])).status,
    422,
  );
});

test('gemini failures degrade gracefully: generic message + real listings', async () => {
  geminiMode = 'http500';
  geminiCalls = 0;
  const res = await chat('used iPhone in Dhaka', 'buyer2');
  assert.equal(res.status, 502, JSON.stringify(res.json));
  assert.equal(res.json.success, false);
  assert.equal(res.json.message, 'The assistant is unavailable right now.');
  assert.equal(geminiCalls, 2, 'one retry on 5xx');
  assert.equal(res.json.data.suggestedListings.length, 1, 'retrieved listings still delivered');
  assert.match(res.json.data.reply, /matching listing/);

  geminiMode = 'auth';
  const authRes = await chat('used iPhone in Dhaka', 'buyer2');
  assert.equal(authRes.status, 503);
  assert.ok(!JSON.stringify(authRes.json).toLowerCase().includes('api key'), 'no auth detail leaks');
  assert.ok(!JSON.stringify(authRes.json).includes('SECRETLEAK'));

  geminiMode = 'timeout';
  const timeoutRes = await chat('used iPhone in Dhaka', 'buyer2');
  assert.equal(timeoutRes.status, 504);
  assert.equal(timeoutRes.json.message, 'The assistant is taking too long. Try again?');

  geminiMode = 'quota';
  const quotaRes = await chat('used iPhone in Dhaka', 'buyer2');
  assert.equal(quotaRes.status, 429);
  assert.match(quotaRes.json.message, /busy right now/);
  assert.equal(quotaRes.headers.get('retry-after'), '34');
  assert.equal(quotaRes.data.suggestedListings.length, 1);

  geminiMode = 'safety';
  const safety = await chat('used iPhone in Dhaka', 'buyer2');
  assert.equal(safety.status, 200);
  assert.match(safety.data.reply, /help with shopping|What are you looking for/);
  assert.equal(safety.data.suggestedListings.length, 1);

  geminiMode = 'ok';
});

test('each provider failure has its own status, one log line and no leak', async () => {
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.join(' '));
  try {
    for (const [mode, status, code, calls] of [
      ['retired', 502, 'AI_MODEL_NOT_FOUND', 1],
      ['badkey', 503, 'AI_AUTH_FAILED', 1],
      ['overloaded', 503, 'AI_OVERLOADED', 2],
      ['network', 502, 'AI_NETWORK_ERROR', 2],
      ['empty', 502, 'AI_EMPTY_RESPONSE', 1],
    ] as const) {
      geminiMode = mode;
      geminiCalls = 0;
      logged.length = 0;
      const res = await chat('used iPhone in Dhaka', 'admin');
      assert.equal(res.status, status, `${mode}: ${JSON.stringify(res.json)}`);
      assert.equal(geminiCalls, calls, `${mode}: attempts`);
      assert.equal(res.data.suggestedListings.length, 1, `${mode}: listings kept`);
      assert.ok(logged.some((line) => line.startsWith(`${code}: `)), `${mode}: ${logged.join(' | ')}`);
      assert.ok(!logged.join(' ').includes('test-gemini-key'), 'key never logged');
      assert.ok(!JSON.stringify(res.json).includes('no longer available'), 'provider text stays server-side');
    }
    geminiMode = 'retired';
    const health = await realFetch(`${apiUrl}/ai/health`, {
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(health.status, 503, 'a retired model is unhealthy even with a valid key');
  } finally {
    console.error = realError;
    geminiMode = 'ok';
  }
});

test('greetings and category questions search for nothing irrelevant', async () => {
  geminiMode = 'ok';
  for (const message of ['Hello, how are you?', 'Which categories do you have?']) {
    const res = await chat(message, 'admin');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.data.suggestedListings, [], message);
    assert.ok(systemText().includes('Electronics, Furniture'), 'category names reach the model');
  }
  // The "s" left over from "what's" must not match every listing.
  const desk = await chat("what's a good desk?", 'admin');
  assert.deepEqual(desk.data.suggestedListings.map((l: any) => l.title), ['Walnut desk']);
  const browse = await chat('recommend something', 'admin');
  assert.equal(browse.data.suggestedListings.length, 4, 'every visible listing, none hidden');
});

test('compound category names, plurals and budgets are understood', async () => {
  const { extractConstraints } = await import('../src/modules/ai-assistant/ai-assistant.service.js');
  const electronics = { _id: electronicsId, name: 'Electronics and Gadgets', slug: 'electronics-and-gadgets' };
  const toys = { _id: furnitureId, name: 'Toys and Baby Products', slug: 'toys-and-baby-products' };
  const extract = (message: string) => extractConstraints(message, [electronics, toys], []);

  for (const message of ['What electronics do you have?', 'show me a gadget']) {
    assert.equal(extract(message).categoryId, electronicsId, message);
    assert.deepEqual(extract(message).keywords, [], message);
  }
  assert.equal(extract('anything for a baby?').categoryId, furnitureId);
  assert.deepEqual(extract('any chairs, budget is 3000 taka').keywords, ['chair']);
  assert.equal(extract('any chairs, budget is 3000 taka').maxPriceBdt, 3000);
  assert.deepEqual(extract('used phone under 30k').keywords, ['phone']);
});

test('missing API key is a generic 503; health endpoint gates on admin', async () => {
  const original = (envModule.env as any).GEMINI_API_KEY;
  (envModule.env as any).GEMINI_API_KEY = undefined;
  try {
    const res = await chat('used iPhone in Dhaka', 'seller');
    assert.equal(res.status, 503);
    assert.equal(res.json.message, 'The assistant is unavailable right now.');
    assert.ok(!JSON.stringify(res.json).toLowerCase().includes('api key'));
    assert.equal(res.data.suggestedListings.length, 1, 'recommendations survive without a key');
    assert.equal(res.data.suggestedCategories[0].slug, 'electronics');

    const headers = { Authorization: `Bearer ${tokens.admin}` };
    const healthRes = await realFetch(`${apiUrl}/ai/health`, { headers });
    assert.equal(healthRes.status, 503);
  } finally {
    (envModule.env as any).GEMINI_API_KEY = original;
  }

  const okHeaders = { Authorization: `Bearer ${tokens.admin}` };
  const health = await realFetch(`${apiUrl}/ai/health`, { headers: okHeaders });
  assert.equal(health.status, 200);
  const healthJson: any = await health.json();
  assert.equal(healthJson.data.status, 'ok');

  const buyerHealth = await realFetch(`${apiUrl}/ai/health`, {
    headers: { Authorization: `Bearer ${tokens.buyer}` },
  });
  assert.equal(buyerHealth.status, 403);
  const anonHealth = await realFetch(`${apiUrl}/ai/health`);
  assert.equal(anonHealth.status, 401);
});

test('rate limiting: guests get 5/hour/IP, signed-in users 20/hour', async () => {
  geminiMode = 'ok';
  // Guest bucket (this IP) — must run after the guest-free scenarios above.
  for (let i = 0; i < 5; i += 1) {
    const res = await chat(`uniqueprobe${i} thing`);
    assert.equal(res.status, 200, `guest request ${i + 1}: ${JSON.stringify(res.json)}`);
  }
  const sixth = await chat('uniqueprobe overflow');
  assert.equal(sixth.status, 429);
  assert.match(sixth.json.message, /asked a lot of questions/i);

  // Authenticated bucket for a fresh user (otherSeller has not chatted yet).
  for (let i = 0; i < 20; i += 1) {
    const res = await chat(`authedprobe${i} item`, 'otherSeller');
    assert.equal(res.status, 200, `authed request ${i + 1}: ${JSON.stringify(res.json)}`);
  }
  const twentyFirst = await chat('authedprobe overflow', 'otherSeller');
  assert.equal(twentyFirst.status, 429);
});
