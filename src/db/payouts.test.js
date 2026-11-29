'use strict';
// The payouts collection (holders' payouts indexed from the token's logs) and the two cycle
// counts GET /fees serves.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');

let mongo; let db; let repo;
test.before(async () => {
  mongo = await startMongo('moontra_payouts_test');
  for (const m of ['../config', './index', './repository']) delete require.cache[require.resolve(m)];
  db = require('./index');
  repo = require('./repository');
  await db.connect();
});
test.after(async () => { if (db) await db.close(); if (mongo) await mongo.stop().catch(() => {}); });
test.beforeEach(async () => {
  for (const c of ['payouts', 'state', 'cycles', 'steps', 'counters']) await db.getDb().collection(c).deleteMany({});
});

const TOKEN = '0x7A11000000000000000000000000000000007A11';
const hash = (n) => `0x${String(n).padStart(64, 'b')}`;
const row = (n, over = {}) => ({
  kind: 'claim', wallet: `0x${String(n).padStart(40, 'c')}`, by: null, amountRaw: String(n), amount: String(n),
  bountyRaw: null, txHash: hash(n), logIndex: 0, block: n, at: new Date(Date.UTC(2026, 10, 29, 0, n)).toISOString(), ...over,
});

test('a payout written twice is stored once', async () => {
  assert.equal(await repo.upsertPayouts(TOKEN, [row(1), row(2)]), 2);
  assert.equal(await repo.upsertPayouts(TOKEN, [row(2), row(3)]), 1);
  assert.equal(await db.getDb().collection('payouts').countDocuments(), 3);
  assert.equal(await repo.upsertPayouts(TOKEN, []), 0);
});

test('two logs in one transaction are two payouts', async () => {
  await repo.upsertPayouts(TOKEN, [row(1, { logIndex: 0 }), row(1, { logIndex: 1, wallet: `0x${'d'.repeat(40)}` })]);
  assert.equal((await repo.getPayoutPage({ token: TOKEN, page: 1, limit: 10 })).total, 2);
});

test('a page is newest first, by block then log index, with the total of every match', async () => {
  await repo.upsertPayouts(TOKEN, [row(1), row(3, { logIndex: 0 }), row(3, { logIndex: 2, txHash: hash(33) }), row(2)]);
  const p1 = await repo.getPayoutPage({ token: TOKEN, page: 1, limit: 2 });
  assert.equal(p1.total, 4);
  assert.deepEqual(p1.rows.map((r) => [r.block, r.log_index]), [[3, 2], [3, 0]]);
  const p2 = await repo.getPayoutPage({ token: TOKEN, page: 2, limit: 2 });
  assert.deepEqual(p2.rows.map((r) => r.block), [2, 1]);
  assert.deepEqual((await repo.getPayoutPage({ token: TOKEN, page: 3, limit: 2 })).rows, []);
  assert.equal('_id' in p1.rows[0], false);
});

test('the wallet search is a case-insensitive part of the address, and only this token counts', async () => {
  const w = '0xAbCdEf0000000000000000000000000000000001';
  await repo.upsertPayouts(TOKEN, [row(1, { wallet: w.toLowerCase() }), row(2), row(3, { wallet: w.toLowerCase(), txHash: hash(9) })]);
  await repo.upsertPayouts('0x9999999999999999999999999999999999999999', [row(4, { wallet: w.toLowerCase(), txHash: hash(44) })]);
  for (const q of ['abcdef', '0xabcd', w.toLowerCase().slice(-36), 'ABCDEF', w.toLowerCase()]) {
    const p = await repo.getPayoutPage({ token: TOKEN, page: 1, limit: 10, wallet: q });
    assert.equal(p.total, 2, q);
    assert.ok(p.rows.every((r) => r.wallet === w.toLowerCase()), q);
  }
  assert.equal((await repo.getPayoutPage({ token: TOKEN, page: 1, limit: 10, wallet: 'fff' })).total, 0);
});

test('the sync cursor is per token and starts unset', async () => {
  assert.equal(await repo.getPayoutCursor(TOKEN), null);
  await repo.setPayoutCursor(TOKEN, { next: 120, from: 100 });
  assert.deepEqual(await repo.getPayoutCursor(TOKEN.toLowerCase()), { next: 120, from: 100 });
  assert.equal(await repo.getPayoutCursor('0x9999999999999999999999999999999999999999'), null);
});

test('paid cycles count only live, complete cycles that distributed something', async () => {
  const live = await repo.createCycle({ dryRun: false });
  await repo.finishCycle(live, { status: 'complete', quote_distributed: 12 });
  const dry = await repo.createCycle({ dryRun: true });
  await repo.finishCycle(dry, { status: 'complete', quote_distributed: 12 });
  const empty = await repo.createCycle({ dryRun: false });
  await repo.finishCycle(empty, { status: 'complete', quote_distributed: 0 });
  const failed = await repo.createCycle({ dryRun: false });
  await repo.finishCycle(failed, { status: 'failed', quote_distributed: 0 });
  await repo.createCycle({ dryRun: false }); // still running
  assert.equal(await repo.countPaidCycles(), 1);
});

test('the claimed total sums live claims only', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.addStep({ cycleId: id, name: 'claim', status: 'ok', signature: hash(7), detail: { quoteClaimed: 1500.5 } });
  await repo.addStep({ cycleId: id, name: 'claim', status: 'ok', signature: `dry_${hash(8)}`, detail: { quoteClaimed: 99 } });
  await repo.addStep({ cycleId: id, name: 'reward', status: 'ok', signature: hash(9), detail: { amount: 750 } });
  assert.equal(await repo.getClaimedTotal(), 1500.5);
});

test('nothing claimed yet is 0', async () => {
  assert.equal(await repo.getClaimedTotal(), 0);
  assert.equal(await repo.countPaidCycles(), 0);
});
