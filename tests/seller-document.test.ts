// Seller document: upload validation, and what a submitted application stores
// and shows. Run with:
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/seller-document.test.ts
//
// Only the Cloudinary upload call is stubbed.

import assert from 'node:assert/strict';
import { v2 as cloudinary } from 'cloudinary';
import { after, before, mock, test } from 'node:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { MongoClient, ObjectId, type Db } from 'mongodb';

const base = process.env.TEST_MONGODB_URI;
if (!base) {
  throw new Error('Set TEST_MONGODB_URI to a local mongodb:// server');
}
const uri = (() => {
  const url = new URL(base);
  url.pathname = `/grabit_document_test_${process.pid}`;
  return url.toString();
})();

const account = (role: string, sellerStatus?: string) => ({
  _id: new ObjectId(),
  name: `${sellerStatus ?? ''} ${role}`.trim(),
  email: `${new ObjectId().toHexString()}@example.com`,
  role,
  ...(sellerStatus ? { sellerStatus } : {}),
  isBanned: false,
});
const accounts = {
  buyer: account('user'),
  buyer2: account('user'),
  pending: account('seller', 'pending'),
  admin: account('admin'),
};
type Who = keyof typeof accounts;
const tokens = {} as Record<Who, string>;

const MB = 1024 * 1024;
const signatures = {
  jpg: [0xff, 0xd8, 0xff, 0xe0],
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  webp: [...Buffer.from('RIFF\0\0\0\0WEBP')],
  pdf: [...Buffer.from('%PDF-1.7\n')],
};
type Kind = keyof typeof signatures;

function bytes(kind: Kind, size = 64): Buffer {
  const buffer = Buffer.alloc(size);
  Buffer.from(signatures[kind]).copy(buffer);
  return buffer;
}

// --- Cloudinary stub ---------------------------------------------------------
let uploads: Record<string, unknown>[] = [];
let failure: { http_code: number; message: string } | null = null;

let db: Db;
let client: MongoClient;
let api: Server;
let auth: Server;
let origin: string;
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
    // Makes the app open the database this test seeds.
    MONGODB_DB_NAME: new URL(uri).pathname.slice(1),
    BETTER_AUTH_URL: issuer,
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: 'test-key',
    CLOUDINARY_API_SECRET: 'test-secret',
    // Keep the developer's real .env out of this run.
    DOTENV_CONFIG_PATH: 'tests/does-not-exist.env',
  });
  delete process.env.SMTP_HOST;

  mock.method(cloudinary.uploader, 'upload_stream', ((
    options: Record<string, unknown>,
    done: (error?: unknown, result?: unknown) => void,
  ) => ({
    end(buffer: Buffer) {
      if (failure) {
        done(failure);
        return;
      }
      uploads.push(options);
      const format = (Object.keys(signatures) as Kind[]).find((kind) =>
        buffer.subarray(0, signatures[kind].length).equals(Buffer.from(signatures[kind])),
      );
      const publicId = `${String(options.folder)}/file${uploads.length}`;
      done(undefined, {
        secure_url: `https://res.cloudinary.com/test-cloud/image/private/s--abc--/v1/${publicId}.${format}`,
        public_id: publicId,
        format,
      });
    },
  })) as never);

  client = await new MongoClient(uri).connect();
  db = client.db();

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
  await db.collection('users').insertMany(Object.values(accounts));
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
  const res = await fetch(`${origin}/api/v1${path}`, init);
  const json = (await res.json()) as { data?: any; message?: string };
  return { status: res.status, data: json.data, json };
}

function upload(content: Buffer, name: string, type: string, who?: Who) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(content)], { type }), name);
  return call('POST', '/uploads/document', who, form);
}

const details = {
  businessName: 'Rahman Traders',
  businessDescription: 'General second-hand goods since 2019.',
};

test('JPG, PNG, WebP and PDF are accepted and stored privately', async () => {
  for (const kind of Object.keys(signatures) as Kind[]) {
    const res = await upload(bytes(kind), `nid.${kind}`, 'application/octet-stream', 'buyer');
    assert.equal(res.status, 201, `${kind}: ${JSON.stringify(res.json)}`);
    assert.match(res.data.url, new RegExp(`/image/private/.+\\.${kind}$`));
    assert.match(res.data.publicId, /^grabit\/private\/docs\//);
    assert.equal(uploads.at(-1)?.type, 'private');
  }
});

test('other content, a missing file and an anonymous caller are refused', async () => {
  const before = uploads.length;
  const exe = await upload(Buffer.from('MZ not a picture'), 'nid.jpg', 'image/jpeg', 'buyer');
  assert.equal(exe.status, 422);
  const gif = await upload(Buffer.from('GIF89a........'), 'nid.gif', 'image/gif', 'buyer');
  assert.equal(gif.status, 422);
  const empty = await upload(Buffer.alloc(0), 'nid.png', 'image/png', 'buyer');
  assert.equal(empty.status, 422);
  const none = await call('POST', '/uploads/document', 'buyer', new FormData());
  assert.equal(none.status, 422);
  const anonymous = await upload(bytes('png'), 'nid.png', 'image/png');
  assert.equal(anonymous.status, 401);
  assert.equal(uploads.length, before);
});

test('the size limit is 4 MB', async () => {
  const atLimit = await upload(bytes('pdf', 4 * MB), 'a.pdf', 'application/pdf', 'buyer');
  assert.equal(atLimit.status, 201);
  const over = await upload(bytes('pdf', 4 * MB + 1), 'b.pdf', 'application/pdf', 'buyer');
  assert.equal(over.status, 413);
  assert.equal(over.json.message, 'File is too large');
});

test('a Cloudinary failure is reported without creating anything', async () => {
  mock.method(console, 'error', () => {});
  failure = { http_code: 500, message: 'boom' };
  const down = await upload(bytes('jpg'), 'nid.jpg', 'image/jpeg', 'buyer');
  assert.equal(down.status, 502);
  failure = { http_code: 400, message: 'Invalid image file' };
  const corrupt = await upload(bytes('jpg'), 'nid.jpg', 'image/jpeg', 'buyer');
  assert.equal(corrupt.status, 422);
  failure = null;
  assert.equal(await db.collection('sellerApplications').countDocuments(), 0);
});

test('an application records the document and hides it from all but admin detail', async () => {
  const asset = (await upload(bytes('pdf'), 'My NID.pdf', 'application/pdf', 'pending')).data;
  const created = await call('POST', '/seller-applications', 'pending', {
    ...details,
    nidOrDocument: asset.url,
    documentFileName: 'My NID.pdf',
    // Ignored: these two are read from the URL.
    documentPublicId: 'someone/else',
    documentFileType: 'text/html',
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));

  const stored = await db
    .collection('sellerApplications')
    .findOne({ userId: accounts.pending._id });
  assert.equal(stored?.nidOrDocument, asset.url);
  assert.equal(stored?.documentUrl, asset.url);
  assert.equal(stored?.documentPublicId, asset.publicId);
  assert.equal(stored?.documentFileName, 'My NID.pdf');
  assert.equal(stored?.documentFileType, 'application/pdf');
  assert.equal(stored?.source, 'registration');

  const mine = await call('GET', '/seller-applications/me', 'pending');
  const list = await call('GET', '/seller-applications', 'admin');
  for (const row of [mine.data, list.data[0]]) {
    assert.equal(row.businessName, details.businessName);
    for (const field of [
      'nidOrDocument',
      'documentUrl',
      'documentPublicId',
      'documentFileName',
      'documentFileType',
    ]) {
      assert.equal(row[field], undefined, field);
    }
  }

  const detail = await call('GET', `/seller-applications/${created.data._id}`, 'admin');
  assert.equal(detail.data.documentFileName, 'My NID.pdf');
  for (const value of [detail.data.nidOrDocument, detail.data.documentUrl]) {
    const link = new URL(value);
    assert.equal(link.hostname, 'api.cloudinary.com');
    assert.equal(link.searchParams.get('public_id'), asset.publicId);
    assert.ok(link.searchParams.get('signature'));
  }
  const other = await call('GET', `/seller-applications/${created.data._id}`, 'buyer');
  assert.equal(other.status, 403);
});

test('a request without a file name and a record without the new fields still work', async () => {
  const asset = (await upload(bytes('png'), 'nid.png', 'image/png', 'buyer')).data;
  const created = await call('POST', '/seller-applications', 'buyer', {
    ...details,
    nidOrDocument: asset.url,
  });
  assert.equal(created.status, 201);
  const stored = await db.collection('sellerApplications').findOne({ userId: accounts.buyer._id });
  assert.equal(stored?.documentFileType, 'image/png');
  assert.equal('documentFileName' in (stored ?? {}), false);

  const legacy = {
    _id: new ObjectId(),
    userId: accounts.buyer2._id,
    ...details,
    nidOrDocument: 'https://res.cloudinary.com/test-cloud/image/upload/v1/private/docs/old.jpg',
    status: 'pending',
    source: 'upgrade',
    createdAt: new Date(),
  };
  await db.collection('sellerApplications').insertOne(legacy);
  const detail = await call('GET', `/seller-applications/${legacy._id.toHexString()}`, 'admin');
  assert.equal(detail.status, 200);
  assert.equal(detail.data.nidOrDocument, legacy.nidOrDocument);
  assert.equal('documentUrl' in detail.data, false);
  const approved = await call('PATCH', `/seller-applications/${legacy._id.toHexString()}/approve`, 'admin');
  assert.equal(approved.status, 200);
});
