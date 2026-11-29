'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFees } = require('./fees');

const cfg = { tokenAddress: '0x7a11', triggerMode: 'accumulation', claimEveryUsd: 25, claimEveryTokens: 1000, quoteSymbol: 'MONTRA' };
const near = (a, b) => Math.abs(a - b) < 1e-9;

// accumulation mode (the default): the meter is in USD, the gate's own unit, so the site's bar
// fills to CLAIM_EVERY_USD

test('accumulation mode serves collected, threshold and the total in USD', () => {
  // 800 MONTRA x $0.015625 = $12.50, against $25
  const f = buildFees({ gauge: { collectedQuote: 800, thresholdQuote: 1600, priceUsd: 0.015625, lastDistributionAt: '2026-11-29T00:00:00.000Z', status: 'collecting', asOf: 'x' }, cycles: 3, claimed: 4800, cfg });
  assert.equal(f.collected, 12.5);
  assert.equal(f.threshold, 25);
  assert.equal(f.cycles, 3);
  assert.equal(f.totalCollected, 87.5); // (4800 claimed + 800 waiting) MONTRA at today's price
  assert.equal(f.lastCycleAt, '2026-11-29T00:00:00.000Z');
  assert.equal(f.symbol, 'USD');
  assert.equal(f.collectedUsd, 12.5);
  assert.equal(f.thresholdUsd, 25);
  assert.equal(f.triggerMode, 'accumulation');
});

test('accumulation mode prices with the bot\'s own reading first, then the fetched price', () => {
  assert.equal(buildFees({ gauge: { collectedQuote: 100 }, priceUsd: 0.02, cfg }).collected, 2);
  assert.equal(buildFees({ gauge: { collectedQuote: 100, priceUsd: 0.05 }, priceUsd: 0.02, cfg }).collected, 5);
});

test('accumulation mode with no price: unknown, unless nothing is waiting; the threshold is always known', () => {
  const blind = buildFees({ gauge: { collectedQuote: 128 }, cfg });
  assert.equal(blind.collected, null);
  assert.equal(blind.threshold, 25);
  const empty = buildFees({ gauge: { collectedQuote: 0 }, cfg });
  assert.equal(empty.collected, 0);
  assert.equal(empty.totalCollected, 0);
  assert.equal(buildFees({ gauge: { collectedQuote: 0 }, claimed: 256, cfg }).totalCollected, null, 'no price for what was claimed');
});

// interval mode: MONTRA, the token the fees accrue in

const intervalCfg = { ...cfg, triggerMode: 'interval' };

test('interval mode serves MONTRA, with the threshold from CLAIM_EVERY_USD at the price', () => {
  const f = buildFees({ gauge: { collectedQuote: 800, thresholdQuote: 1600, priceUsd: 0.015625 }, claimed: 4800, cfg: intervalCfg });
  assert.equal(f.collected, 800);
  assert.equal(f.threshold, 1600);
  assert.equal(f.totalCollected, 5600);
  assert.equal(f.symbol, 'MONTRA');
  assert.ok(near(f.collectedUsd, 12.5));
  assert.ok(near(f.thresholdUsd, 25));
  assert.equal(buildFees({ gauge: { collectedQuote: 1 }, priceUsd: 0.02, cfg: intervalCfg }).threshold, 1250);
  assert.equal(buildFees({ gauge: { collectedQuote: 1, priceUsd: 0.05 }, priceUsd: 0.02, cfg: intervalCfg }).threshold, 500); // the bot's own reading first
});

test('token mode\'s threshold is CLAIM_EVERY_TOKENS and needs no price', () => {
  const f = buildFees({ gauge: { collectedQuote: 10 }, cfg: { ...cfg, triggerMode: 'token' } });
  assert.equal(f.threshold, 1000);
  assert.equal(f.thresholdUsd, null);
});

// hype mode: the meter is in HYPE, the gate's own unit, so the site's bar fills to 1 HYPE

const hypeCfg = { ...cfg, triggerMode: 'hype', claimEveryHype: 1 };

test('hype mode serves collected, threshold and the total in HYPE', () => {
  // 128 MONTRA x $0.25 = $32, and HYPE is $64: half a HYPE
  const f = buildFees({ gauge: { collectedQuote: 128, priceUsd: 0.25, hypeUsd: 64, thresholdQuote: 256 }, cycles: 2, claimed: 256, cfg: hypeCfg });
  assert.equal(f.collected, 0.5);
  assert.equal(f.threshold, 1);
  assert.equal(f.totalCollected, 1.5); // (256 claimed + 128 waiting) MONTRA at today's rate
  assert.equal(f.symbol, 'HYPE');
  assert.equal(f.collectedUsd, 32);
  assert.equal(f.thresholdUsd, 64);
  assert.equal(f.triggerMode, 'hype');
});

test('hype mode prices with the fetched prices when the bot stored none', () => {
  const f = buildFees({ gauge: { collectedQuote: 128 }, priceUsd: 0.25, hypeUsd: 64, cfg: hypeCfg });
  assert.equal(f.collected, 0.5);
  assert.equal(f.thresholdUsd, 64);
});

test('hype mode with no price: unknown, unless nothing is waiting', () => {
  assert.equal(buildFees({ gauge: { collectedQuote: 128, priceUsd: 0.25 }, cfg: hypeCfg }).collected, null);
  assert.equal(buildFees({ gauge: { collectedQuote: 128, hypeUsd: 64 }, cfg: hypeCfg }).collected, null);
  const empty = buildFees({ gauge: { collectedQuote: 0 }, cfg: hypeCfg });
  assert.equal(empty.collected, 0);
  assert.equal(empty.threshold, 1);
  assert.equal(empty.totalCollected, 0);
  assert.equal(buildFees({ gauge: { collectedQuote: 0 }, claimed: 256, cfg: hypeCfg }).totalCollected, null, 'no rate for what was claimed');
  assert.equal(buildFees({ gauge: {}, cfg: { ...hypeCfg, tokenAddress: null } }).collected, 0);
});

test('with no price and no stored threshold, interval mode\'s threshold is unknown rather than guessed', () => {
  assert.equal(buildFees({ gauge: { collectedQuote: 10 }, cfg: intervalCfg }).threshold, null);
});

test('no reading from the bot is null; before launch nothing can be collected, so 0', () => {
  assert.equal(buildFees({ gauge: { collectedQuote: null }, cfg }).collected, null);
  assert.equal(buildFees({ gauge: { collectedQuote: null }, cfg }).totalCollected, null);
  assert.equal(buildFees({ gauge: {}, cfg: { ...cfg, tokenAddress: null } }).collected, 0);
});

test('the fields the site reads are always present', () => {
  const f = buildFees({ gauge: {}, cfg });
  for (const k of ['collected', 'threshold', 'cycles', 'totalCollected', 'lastCycleAt']) assert.ok(k in f, k);
  assert.equal(f.cycles, 0);
  assert.equal(f.lastCycleAt, null);
});
