'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { A, POOL, TEST_KEY, montraWorld, testConfig, testContext } = require('../../test/helpers/montra');
const { loadLaunch, trustProblems, recipientOf, claimableRaw } = require('./launch');
const { hypeBalance, tokenBalance } = require('./balances');

const wallet = new Wallet(TEST_KEY);

test('loadLaunch reads Moontra\'s pool and MONTRA\'s own pool', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const ctx = testContext({ world, wallet });
  const l = await loadLaunch(ctx);
  assert.equal(l.moontra.token, A.moontra);
  assert.equal(l.moontra.poolId, POOL.moontra);
  assert.equal(l.moontra.quote, A.montra);
  assert.equal(l.moontra.quoteIsCurrency0, true); // 0x063f… sorts before 0x7a11…
  assert.equal(l.moontra.hook, A.hook);
  assert.equal(l.montraPool.quote, A.kntq);
  assert.equal(l.montraPool.key.fee, 0x800000);
});

test('loadLaunch refuses without TOKEN_ADDRESS', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const ctx = testContext({ world, wallet, config: testConfig({ tokenAddress: null }) });
  await assert.rejects(loadLaunch(ctx), /TOKEN_ADDRESS is not set/);
});

test('a well-formed launch has no trust problems', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const ctx = testContext({ world, wallet });
  assert.deepEqual(await trustProblems(ctx, await loadLaunch(ctx)), []);
});

test('trust problems: a pool not quoted in MONTRA, an unknown hook, MONTRA delisted', async () => {
  const wrongQuote = montraWorld({ wallet: wallet.address, moontraQuote: A.kntq });
  let ctx = testContext({ world: wrongQuote, wallet });
  assert.match((await trustProblems(ctx, await loadLaunch(ctx))).join('\n'), /not MONTRA/);

  const world = montraWorld({ wallet: wallet.address });
  ctx = testContext({ world, wallet });
  const l = await loadLaunch(ctx);
  world.state.knownHooks.clear();
  world.state.enabledQuotes.delete(A.montra);
  const problems = (await trustProblems(ctx, l)).join('\n');
  assert.match(problems, /hook .* is not a hook Montra's registry names/);
  assert.match(problems, /not an enabled quote/);
});

test('recipient and claimable are read from the hook and the lens', async () => {
  const world = montraWorld({ wallet: wallet.address, claimable: 1234n });
  const ctx = testContext({ world, wallet });
  const l = await loadLaunch(ctx);
  assert.equal(await recipientOf(ctx, l), wallet.address);
  assert.equal(await claimableRaw(ctx, l), 1234n);
});

test('balances: HYPE from eth_getBalance, MONTRA from balanceOf', async () => {
  const world = montraWorld({ wallet: wallet.address, hype: 5n });
  world.setBalance(A.montra, wallet.address, 9n);
  const ctx = testContext({ world, wallet });
  assert.equal(await hypeBalance(ctx), 5n);
  assert.equal(await tokenBalance(ctx, A.montra), 9n);
});

test('the registry is read once per context', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const ctx = testContext({ world, wallet });
  await ctx.addresses();
  const before = world.rpc.calls.length;
  await ctx.addresses();
  assert.equal(world.rpc.calls.length, before);
});
