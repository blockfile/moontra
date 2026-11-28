'use strict';
const { Interface } = require('ethers');
const { latestBlock } = require('../montra/call');
const { buildApprove, buildBuy, buyDirection, quoteExactIn } = require('../montra/trade');
const { allowance } = require('./balances');
const { runStep, findLogs, refuseZeroQuote, heldRow, LegError, ZERO_QUOTE } = require('./steps');

const TRANSFER = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);

// The buyback: MONTRA buys Moontra in Moontra's own pool through LaunchRouter, delivered straight
// to 0x…dEaD (which Montra's token excludes from rewards, docs 1464). One trade, no second send.
async function buyAndBurn(ctx, { cycleId, launch, amount, suffix = '' }) {
  const { router, poolManager } = await ctx.addresses();
  const { key, quoteIsCurrency0, token } = launch.moontra;
  const montra = ctx.config.quoteAddress;
  const approveStep = {
    cycleId, leg: 'buyback', step: `approve${suffix}`, kind: 'approval', cap: 100000n,
    build: async () => ((await allowance(ctx, montra, router)) >= amount ? null : buildApprove({ token: montra, spender: router })),
  };
  // On a resume, an approval already on its way is settled first: a quote that fails or reads 0
  // must not stop the leg while it is out (it would be left behind as an orphan).
  let approve = (await heldRow(ctx, approveStep)) ? await runStep(ctx, approveStep) : undefined;
  // Otherwise quoted first, so a swap with no price sends nothing, not even its approval.
  const zeroForOne = buyDirection(quoteIsCurrency0);
  const expectedOut = await quoteExactIn(ctx.read, router, { key, zeroForOne, amountIn: amount });
  await refuseZeroQuote(ctx, { cycleId, leg: 'buyback', step: `swap${suffix}` }, expectedOut);
  if (approve === undefined) approve = await runStep(ctx, approveStep);
  const slippageBps = Math.round(ctx.config.slippagePct * 100);
  const minOut = (expectedOut * BigInt(10000 - slippageBps)) / 10000n;
  const { timestamp } = await latestBlock(ctx.read);
  const swap = await runStep(ctx, {
    cycleId, leg: 'buyback', step: `swap${suffix}`, kind: 'trade', cap: 400000n,
    // Only a fresh build calls this (a first send, or a rebuild after a confirmed drop): a swap with
    // no price is never built, so it can never trade with minOut 0.
    build: async () => {
      if (expectedOut === 0n) throw new LegError(ZERO_QUOTE);
      return buildBuy({ router, key, quoteIsCurrency0, quote: montra, amountIn: amount, minOut, recipient: ctx.config.deadAddress, deadline: BigInt(timestamp + 300) });
    },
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
