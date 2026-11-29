'use strict';
const express = require('express');
const config = require('../config');
const { getTokenCard, getQuotePrice } = require('../services/montra');
const { getRewards } = require('../services/rewards');
const { getBurns } = require('../services/burns');
const { getGauge } = require('../services/feegauge');

const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const times = (a, b) => (n(a) !== null && n(b) !== null ? a * b : null);

function buildStats({ card = {}, rewards = {}, burns = {}, quote = {}, gauge = {}, symbol, rewardSymbol, tokenAddress, supplyFallback = null }) {
  const priceUsd = n(card.priceUsd);
  const marketCap = n(card.marketCapUsd);
  const holders = n(card.holders);
  const totalRewarded = n(rewards.totalRewarded);
  const rewardUsd = times(totalRewarded, quote.priceUsd);
  const totalBurned = n(burns.totalBurned);
  const supply = n(card.supply) ?? n(supplyFallback);
  const feesEarned = n(card.feesEarned);
  const claimable = n(gauge.collectedQuote);
  const claimTrigger = n(gauge.thresholdQuote) > 0 ? gauge.thresholdQuote : null;
  return {
    marketCap, market_cap_usd: marketCap,
    priceUsd, price: priceUsd, liquidityUsd: null,
    holders, totalHolders: holders,
    totalRewarded, rewardDistributed: totalRewarded,
    // totalDistributed is the MONTRA amount (the site prints it as "Total $MONTRA distributed");
    // its dollar value is totalDistributedUsd.
    totalDistributed: totalRewarded, totalDistributedUsd: rewardUsd,
    totalRewardedUsd: rewardUsd, total_distributed_usd: rewardUsd, rewarded: rewardUsd, rewardUsd,
    totalBurned, burnQuoteSpent: n(burns.burnQuoteSpent), burns: n(burns.burns),
    totalBurnedUsd: times(totalBurned, priceUsd),
    burnedPctOfSupply: totalBurned !== null && supply ? (totalBurned / supply) * 100 : null,
    feesEarned, feesEarnedUsd: times(feesEarned, quote.priceUsd),
    claimable, claimableUsd: times(claimable, quote.priceUsd), claimTrigger,
    claimProgressPct: claimable !== null && claimTrigger ? Math.min(100, (claimable / claimTrigger) * 100) : null,
    claimableAsOf: claimable !== null ? gauge.asOf ?? null : null,
    symbol, rewardSymbol, tokenAddress,
    updatedAt: new Date().toISOString(),
  };
}

const router = express.Router();
router.get('/stats', async (req, res, next) => {
  try {
    const names = ['card', 'rewards', 'burns', 'quote', 'gauge'];
    const settled = await Promise.allSettled([getTokenCard(), getRewards(), getBurns(), getQuotePrice(), getGauge()]);
    const parts = {};
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') parts[names[i]] = r.value || {};
      else { parts[names[i]] = {}; console.warn(`[moontra] stats: ${names[i]} unavailable: ${r.reason && r.reason.message}`); }
    });
    res.json(buildStats({ ...parts, symbol: config.tokenSymbol, rewardSymbol: config.quoteSymbol, tokenAddress: config.tokenAddress, supplyFallback: config.tokenTotalSupply }));
  } catch (err) {
    next(err);
  }
});

module.exports = { router, buildStats };
