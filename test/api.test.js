'use strict';
// The public API end to end, for the routes the site calls: GET /fees and GET /distributions,
// served by server.js from MongoDB (seeded here as the bot would write it).
process.env.DRY_RUN = 'true';
process.env.CORS_ORIGINS = '*';
process.env.TOKEN_ADDRESS = '0x7a11000000000000000000000000000000007a11';
process.env.CLAIM_EVERY_USD = '25';
process.env.TRIGGER_MODE = 'accumulation';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('./helpers/mongo');

let mongo; let db; let repo; let app;
test.before(async () => {
  mongo = await startMongo('moontra_api_test');
  db = require('../src/db');
  repo = require('../src/db/repository');
  app = require('../server');
  await db.connect();
});
test.after(async () => { if (db) await db.close(); if (mongo) await mongo.stop().catch(() => {}); });

async function get(path) {
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  } finally {
    server.close();
  }
}

const TOKEN = process.env.TOKEN_ADDRESS;
const wallets = ['0xaaaa000000000000000000000000000000000001', '0xbbbb000000000000000000000000000000000002'];
const hash = (n) => `0x${String(n).padStart(64, 'e')}`;

test('GET /distributions pages a token\'s payouts newest first, with a total and a wallet search', async () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    kind: i % 3 ? 'push' : 'claim', wallet: wallets[i % 2], by: null, amountRaw: String(i + 1), amount: `0.${i + 1}`,
    bountyRaw: null, txHash: hash(i), logIndex: 0, block: 100 + i, at: new Date(Date.UTC(2026, 10, 29, 0, i)).toISOString(),
  }));
  await repo.upsertPayouts(TOKEN, rows);

  const p1 = await get('/distributions?page=1&limit=8');
  assert.equal(p1.status, 200);
  assert.equal(p1.body.total, 10);
  assert.equal(p1.body.items.length, 8);
  assert.equal(p1.body.items[0].txHash, hash(9));
  assert.deepEqual(Object.keys(p1.body.items[0]).sort(), ['amount', 'block', 'id', 'timestamp', 'txHash', 'txUrl', 'type', 'wallet']);

  const p2 = await get('/api/distributions?page=2&limit=8');
  assert.deepEqual(p2.body.items.map((x) => x.txHash), [hash(1), hash(0)]);

  const search = await get('/distributions?page=1&limit=8&wallet=0xBBBB');
  assert.equal(search.body.total, 5);
  assert.ok(search.body.items.every((x) => x.wallet === wallets[1]));

  const nothing = await get('/distributions?page=1&limit=8&wallet=not-an-address');
  assert.deepEqual(nothing.body, { items: [], total: 0, page: 1, limit: 8 });
});

test('GET /fees serves the gauge in USD, with the $ threshold and the paid cycles', async () => {
  await repo.setDistributionState({ collectedQuote: 793.5, collectedUsd: 12.5, priceUsd: 0.0157, thresholdUsd: 25, thresholdQuote: 1592.36, triggerMode: 'accumulation', status: 'collecting' });
  const id = await repo.createCycle({ dryRun: false });
  await repo.addStep({ cycleId: id, name: 'claim', status: 'ok', signature: hash(77), detail: { quoteClaimed: 1600 } });
  await repo.finishCycle(id, { status: 'complete', quote_distributed: 800 });

  const { status, body } = await get('/fees');
  assert.equal(status, 200);
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  assert.ok(near(body.collected, 793.5 * 0.0157), String(body.collected)); // $12.46 of MONTRA
  assert.equal(body.threshold, 25);
  assert.equal(body.cycles, 1);
  assert.ok(near(body.totalCollected, (1600 + 793.5) * 0.0157), String(body.totalCollected));
  assert.equal(body.symbol, 'USD');
  assert.equal((await get('/api/fees')).status, 200);
});

test('the index lists the two routes', async () => {
  const { body } = await get('/');
  assert.ok(body.endpoints.includes('GET /fees'));
  assert.ok(body.endpoints.includes('GET /distributions?page&limit&wallet'));
});
