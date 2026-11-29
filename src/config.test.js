'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const OWNED = ['TOKEN_ADDRESS', 'DRY_RUN', 'WALLET_PRIVATE_KEY', 'REWARD_PCT', 'BURN_PCT', 'GAS_PCT', 'SLIPPAGE_PCT',
  'TRIGGER_MODE', 'DEV_PAYOUT_ADDRESS', 'EXPLORER_TX_BASE', 'CORS_ORIGINS', 'RPC_URL', 'SEND_RPC_URL', 'MONTRA_ADDRESS',
  'GAS_RESERVE_HYPE', 'CLAIM_EVERY_USD', 'BOT_PORT', 'PAYOUTS_FROM_BLOCK', 'PAYOUTS_SYNC_MS', 'CLAIM_EVERY_HYPE',
  'CLAIM_EVERY_TOKENS', 'TRIGGER_SCHEDULE', 'POLL_SCHEDULE', 'PUSH_ENABLED', 'PUSH_EVERY_MIN', 'PUSH_MIN_USD',
  'PUSH_MAX_PER_DAY', 'PUSH_BATCH', 'HOLDERS_FROM_BLOCK', 'PUSH_MIN_HOLD'];
function load(env = {}) {
  for (const k of OWNED) delete process.env[k];
  Object.assign(process.env, env);
  delete require.cache[require.resolve('./config')];
  return require('./config');
}

test('defaults are the approved design: 50/40/0 with a 10% dev cut, dry run, MONTRA, every 1 HYPE checked each minute', () => {
  const c = load();
  assert.equal(c.dryRun, true);
  assert.deepEqual([c.rewardPct, c.burnPct, c.gasPct, c.devPct], [50, 40, 0, 10]);
  assert.equal(c.quoteAddress, '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327');
  assert.equal(c.registry, '0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7');
  assert.equal(c.deadAddress, '0x000000000000000000000000000000000000dEaD');
  assert.equal(c.chainId, 99901);
  assert.equal(c.rpcUrl, 'https://rpc.montramarkets.xyz');
  assert.equal(c.sendRpcUrl, c.rpcUrl);
  assert.equal(c.triggerMode, 'accumulation');
  assert.equal(c.triggerSchedule, '* * * * *');
  assert.equal(c.pollSchedule, '* * * * *');
  assert.equal(c.tokenAddress, null);
  assert.equal(c.explorerTxBase, null);
});

test('the split refuses a leg outside 0..100 and a sum over 100', () => {
  assert.throws(() => load({ REWARD_PCT: '101' }), /REWARD_PCT/);
  assert.throws(() => load({ BURN_PCT: '-1' }), /BURN_PCT/);
  assert.throws(() => load({ REWARD_PCT: '80', BURN_PCT: '20', GAS_PCT: '10' }), /100/);
  assert.equal(load({ REWARD_PCT: '60', BURN_PCT: '20', GAS_PCT: '10' }).devPct, 10);
  // 0 is a setting, not a blank: it must not fall back to a default.
  assert.deepEqual((({ gasPct, devPct }) => [gasPct, devPct])(load({ REWARD_PCT: '50', BURN_PCT: '40', GAS_PCT: '0' })), [0, 10]);
});

test('the payout index starts where PAYOUTS_FROM_BLOCK says, or at the head, and syncs every minute', () => {
  const c = load();
  assert.equal(c.payoutsFromBlock, null);
  assert.equal(c.payoutsSyncMs, 60_000);
  assert.equal(load({ PAYOUTS_FROM_BLOCK: '1234567' }).payoutsFromBlock, 1234567);
  assert.equal(load({ PAYOUTS_FROM_BLOCK: '0' }).payoutsFromBlock, 0);
  for (const bad of ['-1', '12.5', 'latest']) assert.throws(() => load({ PAYOUTS_FROM_BLOCK: bad }), /PAYOUTS_FROM_BLOCK/, bad);
  assert.throws(() => load({ PAYOUTS_SYNC_MS: '500' }), /PAYOUTS_SYNC_MS/);
});

test('slippage must be below 100', () => {
  assert.throws(() => load({ SLIPPAGE_PCT: '100' }), /SLIPPAGE_PCT/);
});

test('the trigger defaults to every $20 of MONTRA, checked every minute; a mode that cannot be read refuses to start', () => {
  const c = load();
  assert.equal(c.triggerMode, 'accumulation');
  assert.equal(c.claimEveryUsd, 20);
  assert.equal(c.triggerSchedule, c.pollSchedule, 'one task: every poll may fire');
  assert.equal(c.claimEveryHype, 1);
  assert.equal(c.claimEveryTokens, 1500);
  assert.equal(load({ TRIGGER_MODE: 'Token' }).triggerMode, 'token');
  assert.equal(load({ TRIGGER_MODE: 'HYPE' }).triggerMode, 'hype');
  assert.equal(load({ TRIGGER_MODE: ' interval ' }).triggerMode, 'interval');
  assert.equal(load({ CLAIM_EVERY_USD: '12.5' }).claimEveryUsd, 12.5);
  assert.equal(load({ CLAIM_EVERY_HYPE: '0.5' }).claimEveryHype, 0.5);
  // A typo must not swap the $20 gate the site states for another one.
  for (const bad of ['weekly', 'tokens', 'hyper', 'usd']) assert.throws(() => load({ TRIGGER_MODE: bad }), /TRIGGER_MODE/, bad);
  // 0 would fire on any dust every minute.
  for (const bad of ['0', '-1', 'one']) assert.throws(() => load({ CLAIM_EVERY_USD: bad }), /CLAIM_EVERY_USD/, bad);
  for (const bad of ['0', '-1', 'one']) assert.throws(() => load({ CLAIM_EVERY_HYPE: bad }), /CLAIM_EVERY_HYPE/, bad);
});

test('pushing holders\' rewards is on by default: every 4 min at most (360 a day, inside the 400), to every holder owed anything, 300 a send', () => {
  const c = load();
  assert.deepEqual([c.pushEnabled, c.pushEveryMin, c.pushMinUsd, c.pushBatch, c.pushMaxPerDay, c.holdersFromBlock], [true, 4, 0, 300, 400, null]);
  assert.ok((24 * 60) / c.pushEveryMin <= c.pushMaxPerDay, 'a push every interval all day stays inside the daily budget');
  const set = load({ PUSH_ENABLED: 'false', PUSH_EVERY_MIN: '5', PUSH_MIN_USD: '0.1', PUSH_BATCH: '60', PUSH_MAX_PER_DAY: '200', HOLDERS_FROM_BLOCK: '12938644' });
  assert.deepEqual([set.pushEnabled, set.pushEveryMin, set.pushMinUsd, set.pushBatch, set.pushMaxPerDay, set.holdersFromBlock], [false, 5, 0.1, 60, 200, 12938644]);
  for (const bad of ['0', '1.5', 'x']) assert.throws(() => load({ PUSH_EVERY_MIN: bad }), /PUSH_EVERY_MIN/, bad);
  for (const bad of ['-1', 'x']) assert.throws(() => load({ PUSH_MIN_USD: bad }), /PUSH_MIN_USD/, bad);
  assert.equal(load({ PUSH_MIN_USD: '0' }).pushMinUsd, 0);
  // Montra allows 600 non-trade sends a day; the cycles need some of them.
  for (const bad of ['0', '541', '1.5']) assert.throws(() => load({ PUSH_MAX_PER_DAY: bad }), /PUSH_MAX_PER_DAY/, bad);
  // Elysium runs a transaction on at most 20M gas: 300 holders fit with the 30% headroom, 500 do not.
  for (const bad of ['0', '301', '500', 'x']) assert.throws(() => load({ PUSH_BATCH: bad }), /PUSH_BATCH/, bad);
  assert.equal(load({ PUSH_BATCH: '300' }).pushBatch, 300);
  for (const bad of ['-1', '1.5', 'x']) assert.throws(() => load({ HOLDERS_FROM_BLOCK: bad }), /HOLDERS_FROM_BLOCK/, bad);
  assert.throws(() => load({ PUSH_ENABLED: 'maybe' }), /PUSH_ENABLED/);
  // Only holders of 100,000 tokens are pushed, the site's MIN_HOLD; 0 pushes any holder.
  assert.equal(load().pushMinHold, 100_000);
  assert.equal(load({ PUSH_MIN_HOLD: '0' }).pushMinHold, 0);
  assert.equal(load({ PUSH_MIN_HOLD: '250000' }).pushMinHold, 250_000);
  for (const bad of ['-1', 'x']) assert.throws(() => load({ PUSH_MIN_HOLD: bad }), /PUSH_MIN_HOLD/, bad);
});

test('addresses are validated and checksummed', () => {
  assert.throws(() => load({ DEV_PAYOUT_ADDRESS: '0x123' }), /DEV_PAYOUT_ADDRESS/);
  assert.throws(() => load({ TOKEN_ADDRESS: 'nope' }), /TOKEN_ADDRESS/);
  assert.equal(load({ TOKEN_ADDRESS: '0x063f7cc5339f92a5fd7baf3d22233044fda1f327' }).tokenAddress,
    '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327');
});

test('explorer base gets exactly one trailing slash; blank is null', () => {
  assert.equal(load({ EXPLORER_TX_BASE: 'https://x.test/tx//' }).explorerTxBase, 'https://x.test/tx/');
  assert.equal(load({ EXPLORER_TX_BASE: '' }).explorerTxBase, null);
});

test('the wallet is a lazy, non-enumerable getter', () => {
  const dry = load({ DRY_RUN: 'true' });
  assert.equal(Object.keys(dry).includes('wallet'), false);
  assert.equal(dry.walletIsEphemeral, true);
  assert.match(dry.wallet.address, /^0x[0-9a-fA-F]{40}$/);
  const live = load({ DRY_RUN: 'false' });
  assert.throws(() => live.wallet, /WALLET_PRIVATE_KEY is required/);
  const keyed = load({ DRY_RUN: 'false', WALLET_PRIVATE_KEY: '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' });
  assert.equal(keyed.walletIsEphemeral, false);
  assert.equal(keyed.wallet.address, '0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
  assert.throws(() => load({ DRY_RUN: 'false', WALLET_PRIVATE_KEY: 'zz' }).wallet, /Could not parse WALLET_PRIVATE_KEY/);
});

// final fixes I3: a typo refuses to start instead of failing open

test('DRY_RUN accepts only true/false words; a typo refuses to start instead of going LIVE (reviewer probe P4)', () => {
  assert.throws(() => load({ DRY_RUN: 'ture' }), (err) => { assert.equal(err.message, 'DRY_RUN must be true or false, got "ture"'); return true; });
  assert.throws(() => load({ DRY_RUN: 'live' }), /DRY_RUN must be true or false/);
  assert.throws(() => load({ DRY_RUN: '2' }), /DRY_RUN must be true or false/);
  for (const v of ['1', 'true', 'TRUE', ' yes ', 'On']) assert.equal(load({ DRY_RUN: v }).dryRun, true, v);
  for (const v of ['0', 'false', 'False', ' no ', 'OFF']) assert.equal(load({ DRY_RUN: v }).dryRun, false, v);
});

test('blank still means the default for booleans and numbers', () => {
  const c = load({ DRY_RUN: '', SLIPPAGE_PCT: '  ', GAS_RESERVE_HYPE: '' });
  assert.equal(c.dryRun, true);
  assert.equal(c.slippagePct, 5);
  assert.equal(c.gasReserveHype, 0.01);
});

test('a number that is not one refuses to start, naming the key (reviewer probe P5)', () => {
  assert.throws(() => load({ SLIPPAGE_PCT: '0.5%' }), (err) => { assert.equal(err.message, 'SLIPPAGE_PCT is not a number: "0.5%"'); return true; });
  assert.throws(() => load({ GAS_RESERVE_HYPE: 'abc' }), (err) => { assert.equal(err.message, 'GAS_RESERVE_HYPE is not a number: "abc"'); return true; });
  assert.throws(() => load({ CLAIM_EVERY_USD: '$25' }), /CLAIM_EVERY_USD is not a number/);
  assert.throws(() => load({ BOT_PORT: 'Infinity' }), /BOT_PORT is not a number/);
  assert.equal(load({ SLIPPAGE_PCT: '0.5' }).slippagePct, 0.5);
  assert.equal(load({ GAS_RESERVE_HYPE: ' 0.02 ' }).gasReserveHype, 0.02);
});
