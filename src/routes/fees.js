'use strict';

// GET /fees — the site's fee meter: what has been collected toward the next payout cycle, what
// fires a cycle, and how many cycles have paid holders.
//
//   { collected, threshold, cycles, totalCollected, lastCycleAt,
//     symbol, collectedUsd, thresholdUsd, triggerMode, status, asOf }
//
// `collected` is what a claim would pay now: the bot reads LaunchLens.creatorClaimable on every
// poll and stores it (services/feegauge.js), so this route makes no chain call. `symbol` is the
// unit of `collected`, `threshold` and `totalCollected`: the unit of the gate that fires.
//   - accumulation mode (the default): USD. The claimable MONTRA at MONTRA's price from the bot's
//     last reading, against CLAIM_EVERY_USD, so the site's bar fills to $20.
//   - hype mode: HYPE. The claimable MONTRA at MONTRA's and HYPE's prices, against
//     CLAIM_EVERY_HYPE.
//   - token and interval modes: MONTRA, the token the fees accrue in. The threshold is
//     CLAIM_EVERY_TOKENS in token mode, CLAIM_EVERY_USD at MONTRA's price in interval mode.
// In USD and HYPE, `totalCollected` prices what was claimed at today's rate.
// `cycles` counts live cycles that paid holders and moves only when one does, so the site can
// flash its bar on a payout. `totalCollected` is what has been claimed plus what waits to be.

const express = require('express');
const config = require('../config');
const repo = require('../db/repository');
const { getGauge } = require('../services/feegauge');
const { getQuotePrice } = require('../services/montra');
const { cached } = require('../services/cache');

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const positive = (v) => (num(v) !== null && v > 0 ? v : null);

/**
 * Pure: the body in a priced unit (USD in accumulation mode, HYPE in hype mode), the gate's own.
 * `unitUsd` is what one unit is worth in USD. No rate (a price missing) is unknown, unless
 * nothing waits.
 */
function buildPricedFees({ gauge, cycles, claimed, montra, price, unit, unitUsd, threshold, cfg }) {
  const rate = price && unitUsd ? price / unitUsd : null; // units per MONTRA
  const inUnit = (q) => (q === 0 ? 0 : rate ? q * rate : null);
  const collected = montra === null ? null : inUnit(montra);
  return {
    collected,
    threshold,
    cycles,
    totalCollected: collected === null ? null : inUnit(claimed + montra),
    lastCycleAt: gauge.lastDistributionAt ?? null,
    symbol: unit,
    collectedUsd: montra !== null && price ? montra * price : null,
    thresholdUsd: threshold !== null && unitUsd ? threshold * unitUsd : null,
    triggerMode: cfg.triggerMode,
    status: gauge.status ?? 'collecting',
    asOf: gauge.asOf ?? null,
  };
}

/** Pure: the stored gauge, the ledger's counts and fallback prices -> the body. */
function buildFees({ gauge = {}, cycles = 0, claimed = 0, priceUsd = null, hypeUsd = null, cfg = config }) {
  // Before launch nothing can be collected; after it, no reading from the bot is unknown (null).
  const collected = cfg.tokenAddress ? num(gauge.collectedQuote) : 0;
  const price = positive(gauge.priceUsd) ?? positive(priceUsd);
  const priced = { gauge, cycles, claimed, montra: collected, price, cfg };
  if (cfg.triggerMode === 'accumulation') return buildPricedFees({ ...priced, unit: 'USD', unitUsd: 1, threshold: positive(cfg.claimEveryUsd) });
  if (cfg.triggerMode === 'hype') {
    return buildPricedFees({ ...priced, unit: 'HYPE', unitUsd: positive(gauge.hypeUsd) ?? positive(hypeUsd), threshold: positive(cfg.claimEveryHype) });
  }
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
  // The prices are read here only when the bot's own reading has none to offer.
  const missing = config.triggerMode === 'hype'
    ? !positive(gauge.priceUsd) || !positive(gauge.hypeUsd)
    : !positive(gauge.priceUsd);
  let prices = {};
  if (missing) {
    try { prices = await getQuotePrice(); } catch { prices = {}; }
  }
  return buildFees({ gauge, cycles, claimed, priceUsd: prices.priceUsd ?? null, hypeUsd: prices.hypeUsd ?? null });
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
