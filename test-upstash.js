'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function waitForHealth(url, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${url}/health`);
}

function startMockUpstash(store, expectedToken) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'WRONGPASS invalid token' }));
        return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const [cmd, key, val] = body;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (cmd === 'GET') {
          res.end(JSON.stringify({ result: store.has(key) ? store.get(key) : null }));
        } else if (cmd === 'SET') {
          store.set(key, val);
          res.end(JSON.stringify({ result: 'OK' }));
        } else {
          res.end(JSON.stringify({ error: `Unsupported cmd: ${cmd}` }));
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function spawnApp(env) {
  return spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function stopApp(proc) {
  if (!proc || proc.killed) return;
  await new Promise((resolve) => {
    proc.once('exit', resolve);
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (!proc.killed) proc.kill('SIGKILL');
      resolve();
    }, 3000);
  });
}

async function run() {
  const store = new Map();
  const token = 'test_upstash_token_123';
  const mock = await startMockUpstash(store, token);
  const tmpDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'jarikok-upstash-1-'));
  const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'jarikok-upstash-2-'));
  const appPort = 3456;
  const appUrl = `http://127.0.0.1:${appPort}`;
  let app1 = null;
  let app2 = null;

  try {
    // 1. Start instance 1 with empty local dir + mock Upstash
    app1 = spawnApp({
      PORT: String(appPort),
      HOST: '127.0.0.1',
      DATA_DIR: tmpDir1,
      UPSTASH_REDIS_REST_URL: mock.url,
      UPSTASH_REDIS_REST_TOKEN: token,
      REDIS_KEY: 'jarikok:test:v1',
    });
    const h1 = await waitForHealth(appUrl);
    assert.equal(h1.storage, 'upstash-redis');

    // Create a room and claim a seat
    const createRes = await fetch(`${appUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '클라우드 영속성 검증 방', rows: 2, cols: 2 }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const code = created.room.code;

    const claimRes = await fetch(`${appUrl}/api/rooms/${code}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seatId: 'A1',
        name: '영속성테스터',
        sessionToken: 'tok_persist_00000001',
      }),
    });
    assert.equal(claimRes.status, 200);

    // Graceful shutdown flushes to Upstash Redis
    await stopApp(app1);
    app1 = null;
    assert.equal(store.has('jarikok:test:v1'), true, 'Expected Upstash store to contain serialized rooms');

    // 2. Start instance 2 with a COMPLETELY EMPTY local disk (simulating Render free tier restart)
    app2 = spawnApp({
      PORT: String(appPort),
      HOST: '127.0.0.1',
      DATA_DIR: tmpDir2,
      UPSTASH_REDIS_REST_URL: mock.url,
      UPSTASH_REDIS_REST_TOKEN: token,
      REDIS_KEY: 'jarikok:test:v1',
    });
    const h2 = await waitForHealth(appUrl);
    assert.equal(h2.storage, 'upstash-redis');

    const getRes = await fetch(`${appUrl}/api/rooms/${code}`);
    assert.equal(getRes.status, 200);
    const fetched = await getRes.json();
    assert.equal(fetched.room.title, '클라우드 영속성 검증 방');
    assert.equal(fetched.room.seats.A1.occupant.name, '영속성테스터');
    console.log(`UPSTASH PERSISTENCE TEST PASSED! Room ${code} & seat A1 survived ephemeral disk wipe.`);
  } finally {
    await stopApp(app1);
    await stopApp(app2);
    mock.server.close();
    fs.rmSync(tmpDir1, { recursive: true, force: true });
    fs.rmSync(tmpDir2, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('UPSTASH TEST FAILED:', err);
  process.exit(1);
});
