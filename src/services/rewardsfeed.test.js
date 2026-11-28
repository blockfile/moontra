'use strict';

process.env.DRY_RUN = 'true';
process.env.EXPLORER_TX_BASE = 'https://explorer.test/tx';

const test = require('node:test');
const assert = require('node:assert');
const { parseCursor, toRow, txUrlFor } = require('./rewardsfeed');

test('an absent cursor means "start at the newest"', () => {
  assert.strictEqual(parseCursor(undefined), null);
  assert.strictEqual(parseCursor(null), null);
  assert.strictEqual(parseCursor(''), null);
});

test('a numeric cursor is accepted', () => {
  assert.strictEqual(parseCursor('42'), 42);
  assert.strictEqual(parseCursor('0'), 0);
});

test('a malformed cursor is a 400, not a crash', () => {
  assert.throws(() => parseCursor('not-a-number'), (err) => err.status === 400);
  // A "<block>-<logIndex>" form is not valid.
  assert.throws(() => parseCursor('47607407-27'), (err) => err.status === 400);
  assert.throws(() => parseCursor(['1']), (err) => err.status === 400);
  assert.throws(() => parseCursor({}), (err) => err.status === 400);
  assert.throws(() => parseCursor('-5'), (err) => err.status === 400);
});

test('a distribution row becomes the shape the site renders', () => {
  const row = toRow({
    id: 7,
    token: '0xtoken',
    amount_ui: 1.25,
    transfer_signature: `0x${'c'.repeat(64)}`,
    signature: `0x${'b'.repeat(64)}`,
    parked: 3,
    created_at: '2026-08-30T12:00:00.000Z',
  });
  assert.deepStrictEqual(row, {
    id: '7',
    type: 'distribution',
    wallet: '0xtoken',
    amount: 1.25,
    txHash: `0x${'b'.repeat(64)}`,
    transferTxHash: `0x${'c'.repeat(64)}`,
    txUrl: `https://explorer.test/tx/0x${'b'.repeat(64)}`,
    parked: 3,
    at: Date.parse('2026-08-30T12:00:00.000Z'),
  });
});

test('a row with no amount reads as 0, never null — the site formats it', () => {
  const row = toRow({ id: 1, token: '0xa', amount_ui: null, signature: '0xc', created_at: '2026-08-30T00:00:00Z' });
  assert.strictEqual(row.amount, 0);
});

test('an unparseable timestamp is null, not NaN', () => {
  const row = toRow({ id: 1, token: '0xa', amount_ui: 1, signature: '0xc', created_at: 'not a date' });
  assert.strictEqual(row.at, null);
});

// ── explorer links ─────────────────────────────────────────────────────────

test('every payout row carries a link to THIS chain\'s explorer', () => {
  // The site only builds its own URL when the API omits txUrl, and its fallback
  // points at etherscan.io — the wrong chain entirely for these transactions.
  const hash = `0x${'a'.repeat(64)}`;
  const row = toRow(
    { id: 7, token: '0xabc', amount_ui: 1, signature: hash, created_at: '2026-08-30T14:29:24Z' },
    'https://explorer.test/tx/'
  );
  assert.strictEqual(row.txUrl, `https://explorer.test/tx/${hash}`);
});

test('a row with no hash gets no link rather than a broken one', () => {
  assert.strictEqual(txUrlFor(null, 'https://explorer.test/tx/'), null);
  assert.strictEqual(txUrlFor('0xabc', ''), null);
});

test('the configured base is normalised to exactly one trailing slash', () => {
  const config = require('./../config');
  assert.match(config.explorerTxBase, /\/$/);
  assert.doesNotMatch(config.explorerTxBase, /\/\/$/);
});

// ── the shipped path, not just the pure function ───────────────────────────
//
// The unit tests above call toRow directly with an explicit base, which is
// exactly why they missed a live bug: fetchFeedPage did `rows.map(toRow)`, and
// Array.map passes (element, index, array) — so the INDEX landed in toRow's
// second parameter. Row 0 got a null link and row 5 got
// "50x1d29…", which the browser resolved as a path on the site itself.
// This exercises the real function, over several rows.

const { MongoMemoryServer } = require('mongodb-memory-server');

test('every row from fetchFeedPage has a well-formed explorer link', async () => {
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  process.env.MONGODB_DB = 'feed_url_test';
  process.env.TOKEN_ADDRESS = '0x7a11000000000000000000000000000000007a11';
  for (const m of ['./../config', '../db/index', '../db/repository', './rewardsfeed']) {
    delete require.cache[require.resolve(m)];
  }
  const db = require('../db');
  const repo = require('../db/repository');
  const { fetchFeedPage } = require('./rewardsfeed');

  await db.connect();
  const cycleId = await repo.createCycle({ dryRun: false });
  for (let i = 0; i < 5; i += 1) {
    await repo.addDistribution({
      cycleId,
      token: '0x7a11000000000000000000000000000000007a11',
      rewardToken: '0x063f7cc5339f92a5fd7baf3d22233044fda1f327',
      transferSignature: `0x${String(i + 5).repeat(64)}`,
      amountRaw: '1',
      amountUi: 1,
      signature: `0x${String(i).repeat(64)}`,
      status: 'ok',
    });
  }

  const page = await fetchFeedPage({ cursor: null, limit: 5 });
  assert.strictEqual(page.rows.length, 5);

  page.rows.forEach((row, i) => {
    assert.match(
      row.txUrl,
      /^https:\/\/explorer.test\/tx\/0x[0-9a-f]{64}$/,
      `row ${i} must link to this chain's explorer, got ${row.txUrl}`
    );
    assert.ok(row.txUrl.endsWith(row.txHash), `row ${i} link must end with its own hash`);
  });

  await db.close();
  await mongod.stop();
});
