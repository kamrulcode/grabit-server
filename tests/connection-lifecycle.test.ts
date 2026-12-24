// Network interruptions, signing-key outages and shutdown. Run with:
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx tsx --test tests/connection-lifecycle.test.ts
//
// The database is reached through a local proxy that the test can cut, so the
// real driver sees real failures. The database is its own and is dropped.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { after, before, mock, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { MongoClient, ObjectId } from 'mongodb';
import { io as connectSocket } from 'socket.io-client';

const base = process.env.TEST_MONGODB_URI;
if (!base || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|\?|$)/.test(base)) {
  throw new Error('Set TEST_MONGODB_URI to a local mongodb:// server');
}
const dbName = `grabit_lifecycle_test_${process.pid}`;
const target = new URL(base);

let networkUp = true;
const sockets = new Set<net.Socket>();
const proxy = net.createServer((inbound) => {
  if (!networkUp) {
    inbound.destroy();
    return;
  }
  const outbound = net.connect(Number(target.port || 27017), '127.0.0.1');
  for (const [a, b] of [[inbound, outbound], [outbound, inbound]] as const) {
    sockets.add(a);
    a.on('error', () => b.destroy());
    a.on('close', () => {
      sockets.delete(a);
      b.destroy();
    });
    a.pipe(b);
  }
});
const cutNetwork = () => {
  networkUp = false;
  for (const socket of sockets) socket.destroy();
};

const listen = (server: net.Server) =>
  new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve((server.address() as AddressInfo).port),
    );
  });

const userId = new ObjectId();
let keysAvailable = false;
let auth: Server;
let api: Server;
let apiUrl: string;
let issuer: string;
let uri: string;
let token: string;
let expired: string;
let direct: MongoClient;
let database: typeof import('../src/config/db.js');

async function get(path: string, bearer?: string) {
  const response = await fetch(`${apiUrl}${path}`, {
    headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
  });
  await response.arrayBuffer();
  return response.status;
}

before(async () => {
  mock.method(console, 'error', () => {});
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'EdDSA' };
  auth = createServer((_req, res) => {
    res.statusCode = keysAvailable ? 200 : 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(keysAvailable ? { keys: [jwk] } : {}));
  });
  issuer = `http://127.0.0.1:${await listen(auth)}`;
  uri = `mongodb://127.0.0.1:${await listen(proxy)}/?directConnection=true`;

  Object.assign(process.env, {
    NODE_ENV: 'test',
    MONGODB_URI: uri,
    MONGODB_DB_NAME: dbName,
    BETTER_AUTH_URL: issuer,
    DOTENV_CONFIG_PATH: 'tests/does-not-exist.env',
  });
  delete process.env.SMTP_HOST;

  const directUri = new URL(base);
  directUri.searchParams.set('directConnection', 'true');
  directUri.searchParams.delete('replicaSet');
  direct = await new MongoClient(directUri.toString()).connect();
  await direct.db(dbName).collection('users').insertOne({
    _id: userId,
    name: 'Buyer',
    email: 'buyer@example.com',
    role: 'user',
  });

  const sign = (lifetime: string | number) =>
    new SignJWT({ id: userId.toHexString() })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'test' })
      .setIssuer(issuer)
      .setAudience('grabit-api')
      .setExpirationTime(lifetime)
      .sign(privateKey);
  token = await sign('10m');
  expired = await sign(Math.floor(Date.now() / 1000) - 60);

  const { default: app } = await import('../src/app.js');
  database = await import('../src/config/db.js');
  api = createServer(app);
  apiUrl = `http://127.0.0.1:${await listen(api)}`;
});

after(async () => {
  api?.close();
  auth?.close();
  await database?.disconnectDb();
  await direct?.db(dbName).dropDatabase();
  await direct?.close();
  cutNetwork();
  proxy.close();
  mock.restoreAll();
});

test('a first connection that fails does not poison later requests', async () => {
  cutNetwork();
  assert.equal(await get('/api/v1/categories'), 503);
  networkUp = true;
  const statuses = await Promise.all(
    Array.from({ length: 30 }, () => get('/api/v1/categories')),
  );
  assert.deepEqual([...new Set(statuses)], [200]);
});

test('the same client recovers from interruptions during use', async () => {
  const client = database.getClient();
  for (let round = 0; round < 3; round += 1) {
    cutNetwork();
    assert.ok((await get('/api/v1/categories')) >= 500);
    networkUp = true;
    const statuses = await Promise.all(
      Array.from({ length: 10 }, () => get('/api/v1/categories')),
    );
    assert.deepEqual([...new Set(statuses)], [200], `round ${round + 1}`);
  }
  assert.equal(database.getClient(), client, 'the client was replaced');
});

test('unreachable signing keys answer 503, not 401', async () => {
  keysAvailable = false;
  assert.equal(await get('/api/v1/users/me', token), 503);
  keysAvailable = true;
  assert.equal(await get('/api/v1/users/me', token), 200);
  assert.equal(await get('/api/v1/users/me', expired), 401);
  assert.equal(await get('/api/v1/users/me', 'not-a-token'), 401);
});

test('shutdown with a live socket is clean and prompt', async () => {
  keysAvailable = true;
  const free = net.createServer();
  const port = await listen(free);
  await new Promise((resolve) => free.close(resolve));

  // server.ts in its own process; a message stands in for the host's SIGTERM.
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      "process.once('message', () => process.emit('SIGTERM'));" +
        "await import('./src/server.ts');",
    ],
    {
      env: { ...process.env, PORT: String(port), CLIENT_ORIGIN: 'http://localhost:3000' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  let output = '';
  child.stdout?.on('data', (chunk) => (output += chunk));
  child.stderr?.on('data', (chunk) => (output += chunk));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));

  try {
    for (let i = 0; i < 300 && !output.includes('Server listening'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.match(output, /Server listening/);

    const socket = connectSocket(`http://127.0.0.1:${port}`, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });

    const started = Date.now();
    child.send('stop');
    assert.equal(await exited, 0, output);
    assert.ok(Date.now() - started < 8000, 'shutdown waited on the socket');
    assert.doesNotMatch(output, /timed out/);
    socket.close();
  } finally {
    child.kill();
  }
});
