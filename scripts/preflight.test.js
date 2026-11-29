'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { A, TEST_KEY, montraWorld, testConfig, testContext } = require('../test/helpers/montra');
const { runChecks } = require('./preflight');

const wallet = new Wallet(TEST_KEY);
const fetchQuotePrice = async () => ({ priceUsd: 0.5 });
const fetchTokenCard = async () => ({ priceUsd: 0.001, marketCapUsd: 1000, holders: 3, supply: 1e9, feesEarned: 1 });
const line = (r, label) => r.lines.find((l) => l.label === label);

function setup(opts = {}, config = testConfig()) {
  const world = montraWorld({ wallet: wallet.address, claimable: 100n * 10n ** 18n, ...opts });
  const ctx = testContext({ world, wallet, config });
  return { world, ctx, config };
}

test('a good world passes, and the key lines are marked', async () => {
  const { ctx, config } = setup();
  const r = await runChecks({ ctx, config, walletAddress: wallet.address, fetchQuotePrice, fetchTokenCard });
  assert.equal(r.ok, true, JSON.stringify(r.lines));
  for (const label of ['recipient', 'launch', 'gas', 'burn quote', 'gas route', 'montra api']) assert.equal(line(r, label).mark, '✓', label);
  assert.deepEqual(r.lines.map((l) => l.label), ['mode', 'token', 'registry', 'launch', 'recipient', 'claimable', 'gas', 'approvals', 'burn quote', 'gas route', 'montra api']);
  assert.equal(line(r, 'approvals').mark, '·');
});

test('a recipient that is not the wallet fails and names both addresses', async () => {
  const { ctx, config } = setup({ recipient: A.dead });
  const r = await runChecks({ ctx, config, walletAddress: wallet.address, fetchQuotePrice, fetchTokenCard });
  assert.equal(r.ok, false);
  const l = line(r, 'recipient');
  assert.equal(l.mark, '✗');
  assert.ok(l.text.includes(A.dead) && l.text.includes(wallet.address));
});

test('no wallet: the recipient line is a dot and ok does not depend on it', async () => {
  const { ctx, config } = setup({ recipient: A.dead });
  const r = await runChecks({ ctx, config, walletAddress: null, fetchQuotePrice, fetchTokenCard });
  assert.equal(line(r, 'recipient').mark, '·');
  assert.match(line(r, 'recipient').text, /no WALLET_PRIVATE_KEY/);
  assert.equal(r.ok, true);
});

test('a blank TOKEN_ADDRESS fails the token line', async () => {
  const { ctx, config } = setup({}, testConfig({ tokenAddress: null }));
  const r = await runChecks({ ctx, config, walletAddress: null, fetchQuotePrice, fetchTokenCard });
  assert.equal(r.ok, false);
  assert.equal(line(r, 'token').mark, '✗');
  assert.match(line(r, 'token').text, /has not launched yet/);
});

test('too little HYPE fails the gas line', async () => {
  const { ctx, config } = setup({ hype: 0n });
  const r = await runChecks({ ctx, config, walletAddress: wallet.address, fetchQuotePrice, fetchTokenCard });
  assert.equal(line(r, 'gas').mark, '✗');
  assert.equal(r.ok, false);
});

test('an unreachable Montra API fails its line without throwing', async () => {
  const { ctx, config } = setup();
  const r = await runChecks({ ctx, config, walletAddress: wallet.address, fetchQuotePrice: async () => { throw new Error('boom'); }, fetchTokenCard });
  assert.equal(line(r, 'montra api').mark, '✗');
  assert.match(line(r, 'montra api').text, /boom/);
});

test('a split with no gas share does not need the gas route', async () => {
  const { ctx, config } = setup({ routeOut: () => 0n }, testConfig({ rewardPct: 50, burnPct: 40, gasPct: 0, devPct: 10 }));
  const r = await runChecks({ ctx, config, walletAddress: wallet.address, fetchQuotePrice, fetchTokenCard });
  assert.equal(line(r, 'gas route').mark, '·');
  assert.match(line(r, 'gas route').text, /GAS_PCT is 0/);
  assert.equal(r.ok, true, JSON.stringify(r.lines));
});

test('a split with no burn share does not need the burn quote', async () => {
  const { ctx, config } = setup({ buyOut: () => 0n }, testConfig({ rewardPct: 90, burnPct: 0, gasPct: 10, devPct: 0 }));
  const r = await runChecks({ ctx, config, walletAddress: wallet.address, fetchQuotePrice, fetchTokenCard });
  assert.equal(line(r, 'burn quote').mark, '·');
  assert.match(line(r, 'burn quote').text, /BURN_PCT is 0/);
  assert.equal(r.ok, true, JSON.stringify(r.lines));
});

test('a gas share whose route quotes 0 still blocks', async () => {
  const { ctx, config } = setup({ routeOut: () => 0n });
  const r = await runChecks({ ctx, config, walletAddress: wallet.address, fetchQuotePrice, fetchTokenCard });
  assert.equal(line(r, 'gas route').mark, '✗');
  assert.equal(r.ok, false);
});

test('present approvals are shown, and nothing is ever sent', async () => {
  const { world, ctx, config } = setup();
  world.state.allowances.set(`${A.montra}:${wallet.address}:${A.router}`, 1n);
  const r = await runChecks({ ctx, config, walletAddress: wallet.address, fetchQuotePrice, fetchTokenCard });
  assert.match(line(r, 'approvals').text, /LaunchRouter/);
  assert.deepEqual(world.attempts, []);
  assert.deepEqual(world.sent, []);
});
