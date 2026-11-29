'use strict';

// GET /distributions?page&limit&wallet — the site's rewards board: every payout that reached a
// holder's wallet, newest first, from the token's own RewardsPushed and RewardsClaimed logs
// (indexed by the bot, src/jobs/payouts.js). page is 1-based; wallet is any part of an
// address, case-insensitive.
//
//   { items: [{ id, wallet, amount, timestamp, txHash, type, block, txUrl }], total, page, limit }
//
// `amount` is a decimal string in the reward token (MONTRA), at full precision: what reached the
// wallet, with a keeper's 0.25% already taken from a push. `type` is 'push' (a keeper paid it)
// or 'claim' (the holder claimed it). One keeper batch pays many holders in one transaction, so
// `txHash` repeats across items; `id` (txHash:logIndex) does not.
//
// GET /rewards is the other feed: one row per distribution the bot made, the money these
// payouts come from.

const express = require('express');
const config = require('../config');
const repo = require('../db/repository');
const { cachedByKey } = require('../services/cache');

const DEFAULT_LIMIT = 8; // the site's page
const MAX_LIMIT = 50;
const MAX_PAGE = 10_000;
// Every character an address (or a part of one) can hold, already lowercased.
const ADDRESS_PART = /^[0-9a-fx]{0,42}$/;

const wholeNumber = (v) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN);

/** Pure: query string -> { page, limit, wallet, unmatchable }. Never throws. */
function parseQuery(query = {}) {
  const p = wholeNumber(query.page);
  const l = wholeNumber(query.limit);
  const page = Number.isFinite(p) && p >= 1 ? Math.min(p, MAX_PAGE) : 1;
  const limit = Number.isFinite(l) ? Math.min(MAX_LIMIT, Math.max(1, l)) : DEFAULT_LIMIT;
  const raw = typeof query.wallet === 'string' ? query.wallet.trim().toLowerCase() : '';
  // A search that cannot be part of an address matches nothing, and never reaches the database.
  const unmatchable = !ADDRESS_PART.test(raw);
  return { page, limit, wallet: unmatchable ? '' : raw, unmatchable };
}

/** Pure: a stored payout -> the item the site reads. */
function toItem(row, explorerTxBase = config.explorerTxBase) {
  return {
    id: `${row.tx_hash}:${row.log_index}`,
    wallet: row.wallet,
    amount: row.amount,
    timestamp: row.at,
    txHash: row.tx_hash,
    type: row.kind,
    block: row.block,
    txUrl: explorerTxBase ? `${explorerTxBase}${row.tx_hash}` : null,
  };
}

/** Pure: a page of rows -> the body. No `data` key: the site would read it in place of the body. */
function present({ rows, total }, { page, limit }, explorerTxBase = config.explorerTxBase) {
  return { items: rows.map((r) => toItem(r, explorerTxBase)), total, page, limit };
}

// Cached per (page, limit, search): page 1 is polled every 30 s per open tab. Bounded, so
// searches cannot grow memory.
const pages = cachedByKey(config.feedTtlMs, (q) => repo.getPayoutPage({ token: config.tokenAddress, ...q }), { max: 128 });

const router = express.Router();

router.get('/distributions', async (req, res) => {
  const q = parseQuery(req.query);
  // Before launch, or for a search no address can match, the answer is an honest empty page.
  if (!config.tokenAddress || q.unmatchable) return res.json(present({ rows: [], total: 0 }, q));
  try {
    const page = await pages(`${q.page}|${q.limit}|${q.wallet}`, { page: q.page, limit: q.limit, wallet: q.wallet });
    res.json(present(page, q));
  } catch (err) {
    // A 502 gives the board its retry state; an empty 200 would read as "no payouts yet".
    console.warn('[moontra] distributions unavailable:', err.message);
    res.status(502).json({ error: 'distributions unavailable' });
  }
});

module.exports = { router, parseQuery, toItem, present, DEFAULT_LIMIT, MAX_LIMIT };
