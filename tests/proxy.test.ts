// Regression tests for `trust proxy` and IP-based rate limiting behind
// Vercel's proxy. Only routes that never touch the database are called.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, mock, test } from 'node:test';

let api: Server;
let apiUrl: string;
const logged: string[] = [];

before(async () => {
  // NODE_ENV=development on Vercel is the worst case: a copied local .env.
  Object.assign(process.env, {
    VERCEL: '1',
    NODE_ENV: 'development',
    MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
    DOTENV_CONFIG_PATH: 'tests/does-not-exist.env',
  });
  delete process.env.TRUST_PROXY;
  for (const method of ['error', 'warn'] as const) {
    mock.method(console, method, (...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
  }
  const { default: app } = await import('../src/app.js');
  api = createServer(app);
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

after(() => {
  api?.close();
  mock.restoreAll();
});

async function remaining(forwardedFor: string): Promise<number> {
  const response = await fetch(`${apiUrl}/not-a-route`, {
    headers: {
      'X-Forwarded-For': forwardedFor,
      Forwarded: `for=${forwardedFor.split(',').at(-1)!.trim()};proto=https`,
    },
  });
  assert.equal(response.status, 404);
  return Number(response.headers.get('ratelimit-remaining'));
}

test('each client behind the proxy has its own bucket', async () => {
  assert.equal(await remaining('203.0.113.1'), 299);
  assert.equal(await remaining('203.0.113.1'), 298);
  assert.equal(await remaining('203.0.113.2'), 299);
});

test('addresses a client prepends to X-Forwarded-For are ignored', async () => {
  assert.equal(await remaining('198.51.100.1, 203.0.113.3'), 299);
  assert.equal(await remaining('198.51.100.2, 203.0.113.3'), 298);
});

test('rotating IPv6 addresses inside one subnet shares a bucket', async () => {
  assert.equal(await remaining('2001:db8:1:1::1'), 299);
  assert.equal(await remaining('2001:db8:1:1::2'), 298);
});

test('express-rate-limit reports no proxy misconfiguration', () => {
  assert.deepEqual(
    logged.filter((line) => line.includes('ERR_ERL')),
    [],
  );
});

test('trust proxy is a hop count chosen per environment', () => {
  const trustProxy = (vars: Record<string, string>) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
      DOTENV_CONFIG_PATH: 'tests/does-not-exist.env',
      ...vars,
    };
    // The test runner's own context must not leak into the child.
    delete env.NODE_TEST_CONTEXT;
    for (const key of ['VERCEL', 'TRUST_PROXY']) {
      if (!(key in vars)) delete env[key];
    }
    return execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        "const { default: app } = await import('./src/app.ts'); process.stdout.write('hops=' + app.get('trust proxy'));",
      ],
      { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).split('hops=')[1];
  };

  assert.equal(trustProxy({ NODE_ENV: 'development' }), '0');
  assert.equal(trustProxy({ NODE_ENV: 'production' }), '1');
  assert.equal(trustProxy({ NODE_ENV: 'development', VERCEL: '1' }), '1');
  assert.equal(trustProxy({ NODE_ENV: 'production', TRUST_PROXY: '2' }), '2');
  // An empty dashboard value means unset, not zero.
  assert.equal(trustProxy({ NODE_ENV: 'production', TRUST_PROXY: '' }), '1');
});
