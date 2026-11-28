'use strict';

// Total MONTRA paid to holders — summed from this project's own distribution ledger.
//
// The bot claims the creator fees and pays holders in MONTRA, so its own records are
// the only authority on what holders have actually been paid.
//
// `getDistributedTotal` counts only payouts carrying a real on-chain
// transaction hash, so simulated DRY_RUN rows are never included — publishing
// those would show visitors a headline number backed by transactions that do
// not exist.
//
// Null (not 0) before launch: the site hides a null tile, but would render a
// zero as a real "nothing has been paid yet" claim. Once the token is live, a
// real zero means no cycle has paid out yet and is served as 0.

const config = require('./../config');
const repo = require('../db/repository');
const { cached } = require('./cache');

const EMPTY = { totalRewarded: null };

async function fetchRewards() {
  if (!config.tokenAddress) return EMPTY; // pre-launch: nothing to sum
  // Holders are paid MONTRA (the quote token), and the ledger records the token it paid in.
  const { totalUi } = await repo.getDistributedTotal(config.quoteAddress);
  return { totalRewarded: totalUi ?? 0 };
}

// Cached read. On failure the last good value keeps being served (see cache.js).
const getRewards = cached(config.rewardsTtlMs, fetchRewards);

module.exports = { getRewards, fetchRewards, EMPTY };
