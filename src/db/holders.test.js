'use strict';
// The holder index (the pusher's candidates) and the ledger reads that pace the pusher.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');

let mongo; let db; let repo;
test.before(async () => {
  mongo = await startMongo('moontra_holders_test');
  for (const m of ['../config', './index', './repository']) delete require.cache[require.resolve(m)];
  db = require('./index');
  repo = require('./repository');
  await db.connect();
});
test.after(async () => { if (db) await db.close(); if (mongo) await mongo.stop().catch(() => {}); });
test.beforeEach(async () => {
  for (const c of ['holders', 'state', 'sends']) await db.getDb().collection(c).deleteMany({});
});

const TOKEN = '0x7A11000000000000000000000000000000007A11';
const OTHER = '0x0000000000000000000000000000000000000B0B';
const a = (n) => `0x${String(n).padStart(40, 'A')}`;

test('a holder is stored once per token, lowercased, and only that token\'s are listed', async () => {
  assert.equal(await repo.addHolders(TOKEN, [a(1), a(2)]), 2);
  assert.equal(await repo.addHolders(TOKEN, [a(2).toLowerCase(), a(3)]), 1);
  assert.equal(await repo.addHolders(OTHER, [a(9)]), 1);
  assert.equal(await repo.addHolders(TOKEN, []), 0);
  assert.deepEqual((await repo.getHolders(TOKEN)).sort(), [a(1), a(2), a(3)].map((x) => x.toLowerCase()).sort());
});

test('the holder cursor is kept per token, apart from the payout cursor', async () => {
  assert.equal(await repo.getHolderCursor(TOKEN), null);
  await repo.setHolderCursor(TOKEN, { next: 501, from: 100 });
  await repo.setPayoutCursor(TOKEN, { next: 9, from: 9 });
  assert.deepEqual(await repo.getHolderCursor(TOKEN.toLowerCase()), { next: 501, from: 100 });
  assert.deepEqual(await repo.getPayoutCursor(TOKEN), { next: 9, from: 9 });
});

test('the pusher\'s pace counts its live sends that may have gone out, newest first', async () => {
  const send = (step, status, dryRun = false) => repo.recordSend({ cycleId: 'push', leg: 'push', step, status, hash: `0x${step}`, nonce: 1, dryRun, from: a(1) });
  await send('1', 'mined');
  await new Promise((r) => setTimeout(r, 5));
  await send('2', 'sent');
  await send('3', 'refused'); // never taken: not counted
  await send('4', 'mined', true); // a dry run: not counted
  await repo.recordSend({ cycleId: 5, leg: 'reward', step: 'transfer', status: 'mined', hash: '0x5', nonce: 2, dryRun: false, from: a(1) });
  const since = new Date(Date.now() - 60_000).toISOString();
  assert.equal(await repo.countSendsSince({ cycleId: 'push', since }), 2);
  assert.equal(await repo.countSendsSince({ cycleId: 'push', since: new Date(Date.now() + 60_000).toISOString() }), 0);
  assert.equal((await repo.getLastSend({ cycleId: 'push' })).step, '2');
  assert.equal(await repo.getLastSend({ cycleId: 'nothing' }), null);
});
