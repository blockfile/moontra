'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { splitClaim } = require('./split');

const P = (r, b, g) => ({ rewardPct: r, burnPct: b, gasPct: g, devPct: +(100 - r - b - g).toFixed(6) });

test('70/20/10 splits exactly, and the legs re-add to the claim', () => {
  const s = splitClaim(10n ** 21n, P(70, 20, 10));
  assert.deepEqual(s, { reward: 7n * 10n ** 20n, burn: 2n * 10n ** 20n, gas: 10n ** 20n, dev: 0n });
});

test('rounding dust goes to holders, never below zero anywhere', () => {
  const s = splitClaim(7n, P(70, 20, 10));
  assert.equal(s.reward + s.burn + s.gas + s.dev, 7n);
  assert.deepEqual(s, { reward: 6n, burn: 1n, gas: 0n, dev: 0n });
});

test('a split under 100% leaves a dev cut', () => {
  const s = splitClaim(1000n, P(60, 20, 10));
  assert.deepEqual(s, { reward: 600n, burn: 200n, gas: 100n, dev: 100n });
});

test('fractional percentages round to basis points', () => {
  const s = splitClaim(10000n, P(33.33, 33.33, 33.33));
  assert.equal(s.reward + s.burn + s.gas + s.dev, 10000n);
  assert.equal(s.burn, 3333n);
});
