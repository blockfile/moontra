'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildStats } = require('./stats');

const base = { symbol: 'MOONTRA', rewardSymbol: 'MONTRA', tokenAddress: '0x7a11000000000000000000000000000000007a11' };

test('every key is present and null when nothing is known', () => {
  const s = buildStats(base);
  for (const k of ['marketCap', 'priceUsd', 'liquidityUsd', 'holders', 'totalRewarded', 'totalRewardedUsd', 'totalBurned', 'totalBurnedUsd', 'burnedPctOfSupply', 'feesEarned', 'feesEarnedUsd', 'claimable', 'claimableUsd', 'claimTrigger', 'claimProgressPct', 'claimableAsOf']) {
    assert.ok(k in s, k);
    assert.equal(s[k], null, k);
  }
  assert.equal(s.symbol, 'MOONTRA');
  assert.equal(s.rewardSymbol, 'MONTRA');
});

test('values are priced in the right asset', () => {
  const s = buildStats({
    ...base,
    card: { priceUsd: 0.002, marketCapUsd: 2_000_000, holders: 1500, supply: 1e9, feesEarned: 50_000 },
    rewards: { totalRewarded: 35_000 },
    burns: { totalBurned: 10_000_000, burnQuoteSpent: 10_000, burns: 4 },
    quote: { priceUsd: 0.0165 },
    gauge: { collectedQuote: 500, thresholdQuote: 1000, asOf: '2026-11-28T10:00:00.000Z' },
  });
  assert.equal(s.marketCap, 2_000_000);
  assert.equal(s.holders, 1500);
  assert.ok(Math.abs(s.totalRewardedUsd - 577.5) < 1e-9); // MONTRA × MONTRA's price
  assert.ok(Math.abs(s.totalBurnedUsd - 20_000) < 1e-9); // Moontra × Moontra's price
  assert.equal(s.burnedPctOfSupply, 1);
  assert.ok(Math.abs(s.feesEarnedUsd - 825) < 1e-9);
  assert.equal(s.claimProgressPct, 50);
  assert.equal(s.claimableAsOf, '2026-11-28T10:00:00.000Z');
  assert.equal(s.liquidityUsd, null);
});

test('totalDistributed is the MONTRA amount the site shows; its dollar value is totalDistributedUsd', () => {
  const s = buildStats({ ...base, rewards: { totalRewarded: 35_000 }, quote: { priceUsd: 0.0165 } });
  assert.equal(s.totalDistributed, 35_000);
  assert.ok(Math.abs(s.totalDistributedUsd - 577.5) < 1e-9);
  assert.ok(Math.abs(s.total_distributed_usd - 577.5) < 1e-9);
  assert.equal(buildStats(base).totalDistributed, null);
});

test('the supply fallback is used only when the card has no supply', () => {
  const s = buildStats({ ...base, burns: { totalBurned: 5 }, supplyFallback: 100 });
  assert.equal(s.burnedPctOfSupply, 5);
});

test('none of artificialneko\'s NVDA or pons keys leak through', () => {
  const s = buildStats(base);
  for (const k of ['nvdaClaimable', 'nvdaClaimableUsd', 'nvdaClaimTrigger', 'nvdaRewarded', 'ketDistributed', 'sweeps', 'pendingSweepUsd']) assert.equal(k in s, false, k);
});
