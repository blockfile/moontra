'use strict';

// GET /fees — the site's fee meter: what has been collected toward the next payout cycle, in the
// token the fees accrue in (MONTRA), what fires a cycle, and how many cycles have paid holders.
//
//   { collected, threshold, cycles, totalCollected, lastCycleAt,
//     symbol, collectedUsd, thresholdUsd, triggerMode, status, asOf }
//
// `collected` is what a claim would pay now: the bot reads LaunchLens.creatorClaimable on every
// poll and stores it (services/feegauge.js), so this route makes no chain call. `threshold` is
// the trigger in the same unit: CLAIM_EVERY_TOKENS in token mode, CLAIM_EVERY_USD at MONTRA's
// price otherwise. `cycles` counts live cycles that paid holders and moves only when one does,
// so the site can flash its bar on a payout. `totalCollected` is what has been claimed plus what
// waits to be.

const express = require('express');
const config = require('../config');
const repo = require('../db/repository');
const { getGauge } = require('../services/feegauge');
const { getQuotePrice } = require('../services/montra');
const { cached } = require('../services/cache');

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const positive = (v) => (num(v) !== null && v > 0 ? v : null);

/** Pure: the stored gauge, the ledger's counts and a fallback price -> the body. */
function buildFees({ gauge = {}, cycles = 0, claimed = 0, priceUsd = null, cfg = config }) {
  // Before launch nothing can be collected; after it, no reading from the bot is unknown (null).
  const collected = cfg.tokenAddress ? num(gauge.collectedQuote) : 0;
  const price = positive(gauge.priceUsd) ?? positive(priceUsd);
  const threshold = positive(gauge.thresholdQuote)
    ?? (cfg.triggerMode === 'token' ? positive(cfg.claimEveryTokens) : (price ? cfg.claimEveryUsd / price : null));
  return {
    collected,
    threshold,
    cycles,
    totalCollected: collected === null ? null : claimed + collected,
    lastCycleAt: gauge.lastDistributionAt ?? null,
    symbol: cfg.quoteSymbol,
    collectedUsd: collected !== null && price ? collected * price : null,
    thresholdUsd: threshold !== null && price ? threshold * price : null,
    triggerMode: cfg.triggerMode,
    status: gauge.status ?? 'collecting',
    asOf: gauge.asOf ?? null,
  };
}

async function fetchFees() {
  const [gauge, cycles, claimed] = await Promise.all([getGauge(), repo.countPaidCycles(), repo.getClaimedTotal()]);
  // MONTRA's price is read here only when the bot's own reading has none to offer.
  let priceUsd = null;
  if (!positive(gauge.thresholdQuote) || !positive(gauge.priceUsd)) {
    try { priceUsd = (await getQuotePrice()).priceUsd; } catch { priceUsd = null; }
  }
  return buildFees({ gauge, cycles, claimed, priceUsd });
}

// Short TTL: the site polls this every 15 s, and the gauge moves only when the bot ticks.
const getFees = cached(10_000, fetchFees);

const router = express.Router();

router.get('/fees', async (req, res) => {
  try {
    const body = await getFees();
    // The site's meter cannot draw a missing reading; a 503 gives it its retry state.
    if (body.collected === null) return res.status(503).json({ error: 'the fee meter has no reading yet' });
    res.json(body);
  } catch (err) {
    console.warn('[moontra] fee meter unavailable:', err.message);
    res.status(502).json({ error: 'fee meter unavailable' });
  }
});

module.exports = { router, buildFees };
