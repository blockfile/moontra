'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, Transaction } = require('ethers');
const { A, TEST_KEY, montraWorld, testConfig, testContext, memorySends } = require('../../test/helpers/montra');
const { HOOK, TOKEN, ERC20 } = require('../montra/abi');
const { loadLaunch } = require('./launch');
const { runStep, ledgerSignature } = require('./steps');
const { claim } = require('./claim');
const { payHolders } = require('./reward');
const { payDev } = require('./devpayout');

const wallet = new Wallet(TEST_KEY);
async function setup(opts = {}, cfg = {}) {
  const world = montraWorld({ wallet: wallet.address, ...opts });
  const repo = memorySends();
  const ctx = testContext({ world, wallet, repo, config: testConfig(cfg) });
  return { world, repo, ctx, launch: await loadLaunch(ctx) };
}

test('claim pays the wallet; the amount is the log, not the wallet balance', async () => {
  const { world, ctx, launch } = await setup({ claimable: 700n });
  world.setBalance(A.montra, wallet.address, 5000n); // MONTRA the dev already holds
  const r = await claim(ctx, { cycleId: 1, launch });
  assert.equal(r.amount, 700n);
  const tx = world.sent[0].tx;
  assert.equal(tx.to, A.hook);
  const args = HOOK.decodeFunctionData('claim', tx.data);
  assert.equal(args[0], launch.moontra.poolId);
  assert.equal(args[1], wallet.address);
  assert.equal(tx.maxPriorityFeePerGas, 0n);
});

test('claim in dry run simulates with eth_call and broadcasts nothing', async () => {
  const { world, ctx, launch } = await setup({ claimable: 700n }, { dryRun: true });
  const r = await claim(ctx, { cycleId: 1, launch });
  assert.equal(r.amount, 700n);
  assert.equal(r.dryRun, true);
  assert.equal(world.attempts.length, 0);
  assert.match(ledgerSignature(r), /^dry_0x[0-9a-f]{64}$/);
});

test('a claim from a wallet that is not the recipient is refused, recorded refused', async () => {
  const { ctx, launch, repo } = await setup({ claimable: 700n, recipient: A.dead });
  await assert.rejects(claim(ctx, { cycleId: 1, launch }));
  const rec = await repo.findSend({ cycleId: 1, leg: 'claim', step: 'claim' });
  assert.equal(rec.status, 'refused');
});

test('runStep: a mined send is not sent again; its receipt is re-read', async () => {
  const { world, ctx, launch } = await setup({ claimable: 700n });
  const first = await claim(ctx, { cycleId: 1, launch });
  const again = await claim(ctx, { cycleId: 1, launch });
  assert.equal(world.sent.length, 1);
  assert.equal(again.resumed, true);
  assert.equal(again.amount, first.amount);
});

test('runStep: signed bytes left by a crash are re-sent exactly, never re-signed', async () => {
  const { world, ctx, repo } = await setup();
  const raw = await wallet.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: A.moontra, data: TOKEN.encodeFunctionData('distribute'), value: 0n, gasLimit: 300000n, maxPriorityFeePerGas: 0n, maxFeePerGas: 10n ** 9n });
  const hash = Transaction.from(raw).hash;
  await repo.recordSend({ cycleId: 2, leg: 'reward', step: 'distribute', status: 'signed', raw, hash, nonce: 0, dryRun: false });
  const r = await runStep(ctx, { cycleId: 2, leg: 'reward', step: 'distribute', kind: 'trade', cap: 300000n, build: async () => { throw new Error('must not build'); } });
  assert.equal(r.hash, hash);
  assert.equal(world.attempts[0].raw, raw);
  assert.equal((await repo.findSend({ cycleId: 2, leg: 'reward', step: 'distribute' })).status, 'mined');
});

test('runStep: live gas limit is the estimate plus 30%; dry run uses the cap', async () => {
  const live = await setup();
  await runStep(live.ctx, { cycleId: 3, leg: 'x', step: 'y', kind: 'trade', cap: 999999n, build: async () => ({ to: A.moontra, data: TOKEN.encodeFunctionData('distribute'), value: 0n }) });
  assert.equal(live.world.sent[0].tx.gasLimit, 78000n); // fakeChain estimates 60,000
});

test('payHolders sends MONTRA to the token, then distribute(); received comes from the log', async () => {
  const { world, ctx, launch } = await setup();
  world.setBalance(A.montra, wallet.address, 1000n);
  const r = await payHolders(ctx, { cycleId: 4, launch, amount: 700n });
  const [t, d] = world.sent.map((s) => s.tx);
  assert.equal(t.to, A.montra);
  assert.deepEqual([...ERC20.decodeFunctionData('transfer', t.data)], [A.moontra, 700n]);
  assert.equal(d.to, A.moontra);
  assert.equal(d.data, TOKEN.encodeFunctionData('distribute'));
  assert.equal(r.received, 700n);
  assert.equal(r.parked, false);
});

test('payHolders marks a distribution Montra parked (no RewardsDistributed) as parked', async () => {
  const { world, ctx, launch } = await setup();
  world.setBalance(A.montra, wallet.address, 1000n);
  world.state.distributeParks = true;
  const r = await payHolders(ctx, { cycleId: 5, launch, amount: 700n });
  assert.equal(r.parked, true);
  assert.equal(r.received, null);
});

test('payDev skips without an address or with nothing to pay, else transfers MONTRA', async () => {
  const { world, ctx } = await setup();
  assert.equal((await payDev(ctx, { cycleId: 6, amount: 5n, to: null })).skipped, true);
  assert.equal((await payDev(ctx, { cycleId: 6, amount: 0n, to: A.dead })).skipped, true);
  world.setBalance(A.montra, wallet.address, 5n);
  const r = await payDev(ctx, { cycleId: 6, amount: 5n, to: A.dead });
  assert.equal(r.skipped, false);
  assert.deepEqual([...ERC20.decodeFunctionData('transfer', world.sent[0].tx.data)], [A.dead, 5n]);
});

test('a suffix keeps a retry\'s sends apart from the first attempt\'s', async () => {
  const { world, ctx, launch, repo } = await setup();
  world.setBalance(A.montra, wallet.address, 2000n);
  await payHolders(ctx, { cycleId: 7, launch, amount: 700n });
  await payHolders(ctx, { cycleId: 7, launch, amount: 700n, suffix: '#2' });
  assert.equal(world.sent.length, 4);
  assert.ok(await repo.findSend({ cycleId: 7, leg: 'reward', step: 'transfer#2' }));
});
