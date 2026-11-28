'use strict';
const { Interface } = require('ethers');
const { latestBlock } = require('../montra/call');
const { buildApprove, buildBuy, buyDirection, quoteExactIn } = require('../montra/trade');
const { allowance } = require('./balances');
const { runStep, findLogs, refuseZeroQuote } = require('./steps');

const TRANSFER = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);

// The buyback: MONTRA buys Moontra in Moontra's own pool through LaunchRouter, delivered straight
// to 0x…dEaD (which Montra's token excludes from rewards, docs 1464). One trade, no second send.
async function buyAndBurn(ctx, { cycleId, launch, amount, suffix = '' }) {
  const { router, poolManager } = await ctx.addresses();
  const { key, quoteIsCurrency0, token } = launch.moontra;
  const montra = ctx.config.quoteAddress;
  // Quoted first, so a swap with no price sends nothing, not even its approval.
  const zeroForOne = buyDirection(quoteIsCurrency0);
  const expectedOut = await quoteExactIn(ctx.read, router, { key, zeroForOne, amountIn: amount });
  await refuseZeroQuote(ctx, { cycleId, leg: 'buyback', step: `swap${suffix}` }, expectedOut);
  const approve = await runStep(ctx, {
    cycleId, leg: 'buyback', step: `approve${suffix}`, kind: 'approval', cap: 100000n,
    build: async () => ((await allowance(ctx, montra, router)) >= amount ? null : buildApprove({ token: montra, spender: router })),
  });
  const slippageBps = Math.round(ctx.config.slippagePct * 100);
  const minOut = (expectedOut * BigInt(10000 - slippageBps)) / 10000n;
  const { timestamp } = await latestBlock(ctx.read);
  const swap = await runStep(ctx, {
    cycleId, leg: 'buyback', step: `swap${suffix}`, kind: 'trade', cap: 400000n,
    build: async () => buildBuy({ router, key, quoteIsCurrency0, quote: montra, amountIn: amount, minOut, recipient: ctx.config.deadAddress, deadline: BigInt(timestamp + 300) }),
  });
  let bought = null;
  if (swap.receipt) {
    const logs = findLogs(swap.receipt, { address: token, iface: TRANSFER, event: 'Transfer' })
      .filter((l) => l.args.to.toLowerCase() === ctx.config.deadAddress.toLowerCase() && l.args.from.toLowerCase() === poolManager.toLowerCase());
    if (logs.length) bought = logs.reduce((s, l) => s + BigInt(l.args.value), 0n);
  }
  return { amountIn: amount, expectedOut, minOut, bought, swap, approve };
}

module.exports = { buyAndBurn };
