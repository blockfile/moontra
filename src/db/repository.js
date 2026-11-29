'use strict';

const os = require('os');
const { getDb } = require('./index');

const NO_ID = { projection: { _id: 0 } };

// A real on-chain transaction hash. Dry-run rows are stored as `dry_<hash>`, so
// status alone cannot tell a simulated payout from a real one; this can.
const REAL_TX_HASH = '^0x[0-9a-fA-F]{64}$';

const CYCLE_FIELDS = [
  'status', 'mode', 'note', 'error', 'quote_claimed', 'claimed_raw', 'split_raw',
  'quote_distributed', 'quote_burned', 'tokens_burned', 'quote_gas', 'hype_expected',
];

/** Atomic numeric auto-increment, mirroring simple rowids. */
async function nextId(name) {
  const db = getDb();
  const doc = await db.collection('counters').findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  // mongodb v6 returns the document directly; older shapes nest it under .value
  return (doc && doc.seq) ?? (doc && doc.value && doc.value.seq);
}

async function createCycle({ dryRun }) {
  const db = getDb();
  const id = await nextId('cycles');
  await db.collection('cycles').insertOne({
    id,
    status: 'running',
    started_at: new Date().toISOString(),
    finished_at: null,
    dry_run: dryRun ? 1 : 0,
    note: null,
    error: null,
  });
  return id;
}

function pickFields(fields) {
  const $set = {};
  for (const key of CYCLE_FIELDS) {
    if (fields[key] !== undefined) $set[key] = fields[key];
  }
  return $set;
}

/** Set whitelisted fields only; does not finish the cycle. */
async function updateCycle(id, fields = {}) {
  const $set = pickFields(fields);
  if (Object.keys($set).length === 0) return;
  await getDb().collection('cycles').updateOne({ id }, { $set });
}

/** Like updateCycle, plus finished_at (now unless given). */
async function finishCycle(id, fields = {}) {
  const $set = { finished_at: fields.finished_at ?? new Date().toISOString(), ...pickFields(fields) };
  await getDb().collection('cycles').updateOne({ id }, { $set });
}

async function addStep({ cycleId, name, status, signature = null, detail = null }) {
  const db = getDb();
  const id = await nextId('steps');
  await db.collection('steps').insertOne({
    id,
    cycle_id: cycleId,
    name,
    status,
    signature: signature ?? null,
    detail: detail ?? null,
    created_at: new Date().toISOString(),
  });
}

async function getCycleWithSteps(id) {
  const db = getDb();
  const cycle = await db.collection('cycles').findOne({ id }, NO_ID);
  if (!cycle) return null;
  const steps = await db
    .collection('steps')
    .find({ cycle_id: id }, NO_ID)
    .sort({ id: 1 })
    .toArray();
  return { ...cycle, steps };
}

async function getCycles(limit, offset) {
  const db = getDb();
  const total = await db.collection('cycles').countDocuments();
  const items = await db
    .collection('cycles')
    .find({}, NO_ID)
    .sort({ id: -1 })
    .skip(offset)
    .limit(limit)
    .toArray();
  return { total, items };
}

async function getLastCycle() {
  const db = getDb();
  const last = await db.collection('cycles').find({}, NO_ID).sort({ id: -1 }).limit(1).toArray();
  return last.length ? getCycleWithSteps(last[0].id) : null;
}

/** Cycles still marked running, oldest first (a crash left them open). */
async function getUnfinishedCycles() {
  return getDb().collection('cycles').find({ status: 'running' }, NO_ID).sort({ id: 1 }).toArray();
}

async function getStats() {
  const db = getDb();
  const [row] = await db
    .collection('cycles')
    .aggregate([
      {
        $group: {
          _id: null,
          cycles: { $sum: 1 },
          completed: { $sum: { $cond: [{ $eq: ['$status', 'complete'] }, 1, 0] } },
          failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
          skipped: { $sum: { $cond: [{ $eq: ['$status', 'skipped'] }, 1, 0] } },
          total_quote_distributed: { $sum: { $ifNull: ['$quote_distributed', 0] } },
        },
      },
    ])
    .toArray();

  // Sum claimed from the claim STEPS, not the cycles: a step is recorded the
  // moment a claim succeeds, while cycles.quote_claimed is only set at finish.
  const [claimRow] = await db
    .collection('steps')
    .aggregate([
      { $match: { name: 'claim', status: 'ok' } },
      { $group: { _id: null, quote: { $sum: { $ifNull: ['$detail.quoteClaimed', 0] } } } },
    ])
    .toArray();

  return {
    ...(row || { cycles: 0, completed: 0, failed: 0, skipped: 0, total_quote_distributed: 0 }),
    total_quote_claimed: claimRow ? claimRow.quote : 0,
  };
}

/**
 * Reward/buyback/gas/dev legs whose LATEST step of that name in their cycle failed, newest first:
 * a leg a recovery has since paid drops off the list, and a retry that failed too shows once.
 */
async function getFailedLegs(limit = 20) {
  return getDb()
    .collection('steps')
    .aggregate([
      { $match: { name: { $in: ['reward', 'buyback', 'gas', 'dev'] } } },
      { $sort: { id: 1 } },
      { $group: { _id: { cycle_id: '$cycle_id', name: '$name' }, last: { $last: '$$ROOT' } } },
      { $replaceRoot: { newRoot: '$last' } },
      { $match: { status: 'failed' } },
      { $sort: { id: -1 } },
      { $limit: limit },
      { $project: { _id: 0, cycle_id: 1, name: 1, detail: 1, created_at: 1 } },
    ])
    .toArray();
}

/**
 * Upsert the ledger row for one send, keyed by {cycle_id, leg, step}. `raw`
 * (the signed bytes) is written only when given, so a later 'mined' write
 * keeps the bytes the resume path needs.
 */
async function recordSend({ cycleId, leg, step, status, raw, hash, nonce, dryRun, from, error, note }) {
  const $set = {
    status,
    hash: hash ?? null,
    nonce: nonce ?? null,
    from: from ? String(from).toLowerCase() : null,
    dry_run: dryRun ? 1 : 0,
    at: new Date().toISOString(),
  };
  if (raw !== undefined && raw !== null) $set.raw = raw;
  if (error !== undefined && error !== null) $set.error = error;
  if (note !== undefined && note !== null) $set.note = note;
  await getDb()
    .collection('sends')
    .updateOne({ cycle_id: cycleId, leg, step }, { $set }, { upsert: true });
}

async function findSend({ cycleId, leg, step }) {
  return getDb().collection('sends').findOne({ cycle_id: cycleId, leg, step }, NO_ID);
}

/** Every send row of one cycle's leg (all its steps and retries). */
async function getSends({ cycleId, leg }) {
  return getDb().collection('sends').find({ cycle_id: cycleId, leg }, NO_ID).toArray();
}

/**
 * The first phase of a drop: `{ at, count, hash }` marks held bytes whose nonce looks used while
 * no node knows them; null clears it. The row's status is left alone.
 */
async function markDropSuspect({ cycleId, leg, step }, suspect) {
  const update = suspect ? { $set: { drop_suspect: suspect } } : { $unset: { drop_suspect: '' } };
  await getDb().collection('sends').updateOne({ cycle_id: cycleId, leg, step }, update);
}

/**
 * Live sends that were signed or sent but never confirmed, oldest first. A `dropped` row (bytes
 * whose nonce another transaction took) moved nothing and is not listed.
 */
async function getUnsettledSends() {
  return getDb()
    .collection('sends')
    .find(
      { status: { $in: ['signed', 'sent'] }, dry_run: 0, raw: { $exists: true, $ne: null } },
      NO_ID
    )
    .sort({ at: 1 })
    .toArray();
}

/**
 * Unsettled sends whose cycle is no longer running: a recovery's send that may have gone out.
 * Nothing resumes these by itself; the same recovery, run again, settles one.
 */
async function getOrphanedSends() {
  const running = new Set((await getUnfinishedCycles()).map((c) => c.id));
  return (await getUnsettledSends()).filter((s) => !running.has(s.cycle_id));
}

/**
 * Record one distribution. Idempotent per (cycleId, signature): a cycle resumed
 * after a crash returns the existing row's id and writes nothing.
 */
async function addDistribution({
  cycleId, token, rewardToken, amountRaw, amountUi, transferSignature, signature,
  receivedRaw = null, parked = null, status = 'ok',
}) {
  const db = getDb();
  // Idempotent per cycle on the transfer (each real distribution has its own), else on the signature.
  const dedupe = transferSignature !== null && transferSignature !== undefined
    ? { transfer_signature: transferSignature }
    : (signature !== null && signature !== undefined ? { signature } : null);
  if (dedupe) {
    const existing = await db.collection('distributions').findOne({ cycle_id: cycleId, ...dedupe }, NO_ID);
    if (existing) return existing.id;
  }
  const id = await nextId('distributions');
  await db.collection('distributions').insertOne({
    id,
    cycle_id: cycleId,
    token: String(token).toLowerCase(),
    reward_token: String(rewardToken).toLowerCase(),
    amount_raw: String(amountRaw),
    amount_ui: amountUi ?? null,
    transfer_signature: transferSignature ?? null,
    signature: signature ?? null,
    received_raw: receivedRaw,
    parked,
    status,
    created_at: new Date().toISOString(),
  });
  return id;
}

/**
 * One page of real (on-chain) distributions, newest first. The cursor is the
 * numeric id of the last row served. Dry-run rows are excluded HERE: their
 * `dry_` signature fails the real-hash test.
 */
async function getDistributionPage(limit, afterId = null) {
  const db = getDb();
  const filter = { status: 'ok', signature: { $regex: REAL_TX_HASH } };
  if (afterId !== null && afterId !== undefined && afterId !== '') {
    filter.id = { $lt: Number(afterId) };
  }
  // One extra row tells us whether a further page exists.
  const found = await db
    .collection('distributions')
    .find(filter, NO_ID)
    .sort({ id: -1 })
    .limit(limit + 1)
    .toArray();

  const rows = found.slice(0, limit);
  const more = found.length > limit;
  const last = rows[rows.length - 1];
  return { rows, nextCursor: more && last ? String(last.id) : null };
}

/** Total for ONE reward token, real on-chain distributions only. */
async function getDistributedTotal(rewardToken) {
  const db = getDb();
  const [row] = await db
    .collection('distributions')
    .aggregate([
      {
        $match: {
          reward_token: String(rewardToken).toLowerCase(),
          status: 'ok',
          signature: { $regex: REAL_TX_HASH },
        },
      },
      {
        $group: {
          _id: null,
          sends: { $sum: 1 },
          totalUi: { $sum: { $ifNull: ['$amount_ui', 0] } },
        },
      },
      { $project: { _id: 0, sends: 1, totalUi: 1 } },
    ])
    .toArray();
  return { totalUi: row ? row.totalUi : 0, sends: row ? row.sends : 0, holders: null };
}

/** One page of BURN events (completed buyback steps with a real hash), newest first. */
async function getBurnPage(limit, afterId = null) {
  const db = getDb();
  const filter = {
    name: 'buyback',
    status: 'ok',
    'detail.burned': true,
    signature: { $regex: REAL_TX_HASH },
  };
  if (afterId !== null && afterId !== undefined && afterId !== '') {
    filter.id = { $lt: Number(afterId) };
  }
  const found = await db
    .collection('steps')
    .find(filter, NO_ID)
    .sort({ id: -1 })
    .limit(limit + 1)
    .toArray();

  const rows = found.slice(0, limit);
  const more = found.length > limit;
  const last = rows[rows.length - 1];
  return { rows, nextCursor: more && last ? String(last.id) : null };
}

/**
 * Everything bought and burned, summed from the buyback STEPS (written the
 * moment they succeed). Real hash only; `burned: true` excludes the
 * bought-but-not-burned state.
 */
async function getBurnTotal() {
  const db = getDb();
  const [row] = await db
    .collection('steps')
    .aggregate([
      {
        $match: {
          name: 'buyback',
          status: 'ok',
          'detail.burned': true,
          signature: { $regex: REAL_TX_HASH },
        },
      },
      {
        $group: {
          _id: null,
          burns: { $sum: 1 },
          tokensBurned: { $sum: { $ifNull: ['$detail.tokensBought', 0] } },
          quoteSpent: { $sum: { $ifNull: ['$detail.quoteSpent', 0] } },
        },
      },
      { $project: { _id: 0, burns: 1, tokensBurned: 1, quoteSpent: 1 } },
    ])
    .toArray();
  return row || { tokensBurned: 0, quoteSpent: 0, burns: 0 };
}

/**
 * The fee gauge the public /distribution endpoint serves. Written by the bot,
 * read by the API; Mongo is all the two processes share.
 */
async function setDistributionState(patch) {
  const db = getDb();
  await db.collection('state').updateOne(
    { _id: 'distribution' },
    { $set: { ...patch, at: new Date().toISOString() } },
    { upsert: true }
  );
}

async function getDistributionState() {
  const db = getDb();
  return db.collection('state').findOne({ _id: 'distribution' }, { projection: { _id: 0 } });
}

/**
 * The single-bot lease. True when the lock was absent, expired, or already `owner`'s (it is then
 * renewed for `ttlMs`); false while another live owner holds it. One atomic upsert: when the
 * filter matches nothing, the upsert's insert collides on `_id` with the other owner's live doc.
 * `now`, `host` and `pid` are for tests.
 */
async function acquireBotLock(owner, ttlMs, { now = new Date(), host = os.hostname(), pid = process.pid } = {}) {
  try {
    await getDb().collection('state').findOneAndUpdate(
      { _id: 'bot-lock', $or: [{ owner }, { expiresAt: { $lt: now } }] },
      { $set: { owner, host, pid, expiresAt: new Date(now.getTime() + ttlMs), renewedAt: now } },
      { upsert: true }
    );
    return true;
  } catch (err) {
    if (err && err.code === 11000) return false;
    throw err;
  }
}

/** Deletes the lock only if `owner` holds it. */
async function releaseBotLock(owner) {
  await getDb().collection('state').deleteOne({ _id: 'bot-lock', owner });
}

async function getBotLock() {
  return getDb().collection('state').findOne({ _id: 'bot-lock' }, { projection: { _id: 0 } });
}

/**
 * Holders' payouts, indexed by the bot from the token's RewardsPushed / RewardsClaimed logs
 * (src/chain/payouts.js). One row per log, keyed by (tx_hash, log_index), so a range read twice
 * stores nothing new. Returns how many rows were new.
 */
async function upsertPayouts(token, rows) {
  if (!rows.length) return 0;
  const t = String(token).toLowerCase();
  const out = await getDb().collection('payouts').bulkWrite(rows.map((r) => ({
    updateOne: {
      filter: { tx_hash: r.txHash.toLowerCase(), log_index: r.logIndex },
      update: { $setOnInsert: {
        token: t, kind: r.kind, wallet: r.wallet.toLowerCase(), by: r.by, amount_raw: r.amountRaw, amount: r.amount,
        bounty_raw: r.bountyRaw, block: r.block, at: r.at, indexed_at: new Date().toISOString(),
      } },
      upsert: true,
    },
  })), { ordered: false });
  return out.upsertedCount;
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * One page of a token's payouts, newest first, and how many match. `wallet` is matched as a
 * case-insensitive part of the address; `page` is 1-based.
 */
async function getPayoutPage({ token, page, limit, wallet = '' }) {
  const filter = { token: String(token).toLowerCase() };
  if (wallet) filter.wallet = { $regex: escapeRegex(String(wallet).toLowerCase()) };
  const coll = getDb().collection('payouts');
  const [total, rows] = await Promise.all([
    coll.countDocuments(filter),
    coll.find(filter, NO_ID).sort({ block: -1, log_index: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
  ]);
  return { rows, total };
}

/** Where the payout index stands for a token: the next block to read, and the block it began at. */
async function getPayoutCursor(token) {
  const doc = await getDb().collection('state').findOne({ _id: `payouts:${String(token).toLowerCase()}` });
  return doc ? { next: doc.next_block, from: doc.from_block } : null;
}

async function setPayoutCursor(token, { next, from }) {
  await getDb().collection('state').updateOne(
    { _id: `payouts:${String(token).toLowerCase()}` },
    { $set: { next_block: next, from_block: from, at: new Date().toISOString() } },
    { upsert: true }
  );
}

/**
 * Every address that has ever received the token (from its Transfer logs), the pusher's
 * candidates. Stored once per (token, address). Returns how many were new.
 */
async function addHolders(token, addresses) {
  if (!addresses.length) return 0;
  const t = String(token).toLowerCase();
  const at = new Date().toISOString();
  const out = await getDb().collection('holders').bulkWrite(addresses.map((a) => ({
    updateOne: { filter: { token: t, address: String(a).toLowerCase() }, update: { $setOnInsert: { at } }, upsert: true },
  })), { ordered: false });
  return out.upsertedCount;
}

async function getHolders(token) {
  const rows = await getDb().collection('holders').find({ token: String(token).toLowerCase() }, { projection: { _id: 0, address: 1 } }).toArray();
  return rows.map((r) => r.address);
}

/** Where the holder index stands for a token: the next block to read, and the block it began at. */
async function getHolderCursor(token) {
  const doc = await getDb().collection('state').findOne({ _id: `holders:${String(token).toLowerCase()}` });
  return doc ? { next: doc.next_block, from: doc.from_block } : null;
}

async function setHolderCursor(token, { next, from }) {
  await getDb().collection('state').updateOne(
    { _id: `holders:${String(token).toLowerCase()}` },
    { $set: { next_block: next, from_block: from, at: new Date().toISOString() } },
    { upsert: true }
  );
}

// A live send that may have reached Montra: anything but refused (never taken) or dropped.
const WENT_OUT = ['signed', 'sent', 'mined', 'reverted'];

/** How many live sends of one ledger cycle (the pusher's 'push') were made since `since` (ISO). */
async function countSendsSince({ cycleId, since }) {
  return getDb().collection('sends').countDocuments({ cycle_id: cycleId, dry_run: 0, status: { $in: WENT_OUT }, at: { $gte: since } });
}

/** The newest live send of one ledger cycle, or null. */
async function getLastSend({ cycleId }) {
  return getDb().collection('sends').find({ cycle_id: cycleId, dry_run: 0, status: { $in: WENT_OUT } }, NO_ID).sort({ at: -1 }).limit(1).next();
}

/** Live cycles that paid holders: what the site counts as payout cycles. */
async function countPaidCycles() {
  return getDb().collection('cycles').countDocuments({ status: 'complete', dry_run: 0, quote_distributed: { $gt: 0 } });
}

/** Every quote token claimed by a live claim (a real hash on its step), in whole units. */
async function getClaimedTotal() {
  const [row] = await getDb().collection('steps').aggregate([
    { $match: { name: 'claim', status: 'ok', signature: { $regex: REAL_TX_HASH } } },
    { $group: { _id: null, quote: { $sum: { $ifNull: ['$detail.quoteClaimed', 0] } } } },
  ]).toArray();
  return row ? row.quote : 0;
}

module.exports = {
  REAL_TX_HASH,
  createCycle,
  updateCycle,
  finishCycle,
  addStep,
  getCycleWithSteps,
  getCycles,
  getLastCycle,
  getStats,
  getUnfinishedCycles,
  getFailedLegs,
  recordSend,
  findSend,
  getSends,
  markDropSuspect,
  getUnsettledSends,
  getOrphanedSends,
  addDistribution,
  getDistributionPage,
  getDistributedTotal,
  getBurnTotal,
  getBurnPage,
  setDistributionState,
  getDistributionState,
  acquireBotLock,
  releaseBotLock,
  getBotLock,
  upsertPayouts,
  getPayoutPage,
  getPayoutCursor,
  setPayoutCursor,
  addHolders,
  getHolders,
  getHolderCursor,
  setHolderCursor,
  countSendsSince,
  getLastSend,
  countPaidCycles,
  getClaimedTotal,
};
