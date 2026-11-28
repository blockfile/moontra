'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, MaxUint256 } = require('ethers');
const { A, TEST_KEY, montraWorld, testConfig, testContext } = require('../../test/helpers/montra');
const { ERC20, ROUTER } = require('../montra/abi');
const { PERMIT2, UNIVERSAL_ROUTER, MAX_UINT160 } = require('../montra/universal');
const { loadLaunch } = require('./launch');
const { buyAndBurn } = require('./burn');
const { sellForGas } = require('./gas');

const wallet = new Wallet(TEST_KEY);
const gasWorld = (opts = {}) => montraWorld({ wallet: wallet.address, ...opts });

async function setup(world, cfg = {}) {
  const ctx = testContext({ world, wallet, config: testConfig(cfg) });
  return { ctx, launch: await loadLaunch(ctx) };
}

test('buyAndBurn approves the router once, buys Moontra with MONTRA and sends it to 0x…dEaD', async () => {
  const world = montraWorld({ wallet: wallet.address });
  world.setBalance(A.montra, wallet.address, 1000n);
  const { ctx, launch } = await setup(world);
  const r = await buyAndBurn(ctx, { cycleId: 1, launch, amount: 200n });
  const [approve, swap] = world.sent.map((s) => s.tx);
  assert.deepEqual([...ERC20.decodeFunctionData('approve', approve.data)], [A.router, MaxUint256]);
  const s = ROUTER.decodeFunctionData('swapExactIn', swap.data)[0];
  assert.equal(s.recipient, A.dead);
  assert.equal(s.zeroForOne, true); // MONTRA is currency0: buying Moontra
  assert.equal(s.amountIn, 200n);
  assert.equal(r.expectedOut, 600n);
  assert.equal(s.minAmountOut, 570n); // 600 less 5%
  assert.equal(swap.value, 0n);
  assert.equal(r.bought, 600n);
  // a second burn needs no approval
  await buyAndBurn(ctx, { cycleId: 2, launch, amount: 100n });
  assert.equal(world.sent.length, 3);
});

test('sellForGas skips once the wallet holds GAS_CEILING_HYPE', async () => {
  const world = gasWorld({ hype: 2n * 10n ** 18n });
  const { ctx, launch } = await setup(world, { gasCeilingHype: 1 });
  const r = await sellForGas(ctx, { cycleId: 1, launch, amount: 100n });
  assert.equal(r.skipped, true);
  assert.equal(world.sent.length, 0);
});

test('sellForGas approves MONTRA to Permit2 and Permit2 to the router, then sells through the route', async () => {
  const world = gasWorld();
  world.setBalance(A.montra, wallet.address, 10n ** 22n);
  const { ctx, launch } = await setup(world);
  const amount = 8n * 10n ** 18n;
  const r = await sellForGas(ctx, { cycleId: 1, launch, amount });
  const [erc20, permit2, execute] = world.sent.map((s) => s.tx);
  assert.equal(erc20.to, A.montra);
  assert.deepEqual([...ERC20.decodeFunctionData('approve', erc20.data)], [A.permit2, MaxUint256]);
  assert.equal(permit2.to, A.permit2);
  const pa = PERMIT2.decodeFunctionData('approve', permit2.data);
  assert.equal(pa[0], A.montra);
  assert.equal(pa[1], A.universalRouter);
  assert.equal(pa[2], MAX_UINT160);
  assert.equal(execute.to, A.universalRouter);
  assert.equal(UNIVERSAL_ROUTER.decodeFunctionData('execute', execute.data)[0], '0x10');
  assert.equal(r.expectedOut, amount / 4000n);
  assert.equal(r.minOut, (amount / 4000n) * 9500n / 10000n);
  // the next sale reuses both approvals
  await sellForGas(ctx, { cycleId: 2, launch, amount });
  assert.equal(world.sent.length, 4);
});
