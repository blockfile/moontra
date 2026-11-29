'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFees } = require('./fees');

const cfg = { tokenAddress: '0x7a11', triggerMode: 'accumulation', claimEveryUsd: 25, claimEveryTokens: 1000, quoteSymbol: 'MONTRA' };
const near = (a, b) => Math.abs(a - b) < 1e-9;

test('collected and threshold are both in MONTRA, the token the fees accrue in', () => {
  const f = buildFees({ gauge: { collectedQuote: 800, thresholdQuote: 1600, priceUsd: 0.015625, lastDistributionAt: '2026-11-29T00:00:00.000Z', status: 'collecting', asOf: 'x' }, cycles: 3, claimed: 4800, cfg });
  assert.equal(f.collected, 800);
  assert.equal(f.threshold, 1600);
  assert.equal(f.cycles, 3);
  assert.equal(f.totalCollected, 5600); // claimed so far plus what waits to be claimed
  assert.equal(f.lastCycleAt, '2026-11-29T00:00:00.000Z');
  assert.equal(f.symbol, 'MONTRA');
  assert.ok(near(f.collectedUsd, 12.5));
  assert.ok(near(f.thresholdUsd, 25));
});

test('with no stored threshold, accumulation mode works it out from CLAIM_EVERY_USD at the price', () => {
  assert.equal(buildFees({ gauge: { collectedQuote: 1 }, priceUsd: 0.02, cfg }).threshold, 1250);
  assert.equal(buildFees({ gauge: { collectedQuote: 1, priceUsd: 0.05 }, priceUsd: 0.02, cfg }).threshold, 500); // the bot's own reading first
});

test('token mode\'s threshold is CLAIM_EVERY_TOKENS and needs no price', () => {
  const f = buildFees({ gauge: { collectedQuote: 10 }, cfg: { ...cfg, triggerMode: 'token' } });
  assert.equal(f.threshold, 1000);
  assert.equal(f.thresholdUsd, null);
});

test('with no price and no stored threshold, the threshold is unknown rather than guessed', () => {
  assert.equal(buildFees({ gauge: { collectedQuote: 10 }, cfg }).threshold, null);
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
