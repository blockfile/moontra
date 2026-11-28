'use strict';
const { MaxUint256, ZeroAddress, parseEther } = require('ethers');
const { latestBlock, callView } = require('../montra/call');
const { buildApprove } = require('../montra/trade');
const { PERMIT2, MAX_UINT160, gasPath, encodeExactIn, buildExecute, quoteRoute } = require('../montra/universal');
const { allowance, hypeBalance } = require('./balances');
const { runStep, refuseZeroQuote, heldRow, LegError, ZERO_QUOTE } = require('./steps');

const PERMIT_FOR_SEC = 30 * 24 * 3600; // a month; renewed when under a day remains
const RENEW_UNDER_SEC = 24 * 3600;

// The gas share: MONTRA sold for HYPE that stays in the wallet to pay the bot's own gas.
async function sellForGas(ctx, { cycleId, launch, amount, suffix = '', ignoreCeiling = false }) {
  const { config } = ctx;
  const { permit2, universalRouter, quoter } = await ctx.addresses();
  const montra = config.quoteAddress;
  let blockTime = null; // the Permit2 expiry counts from the first block read
  const firstBlockTime = async () => {
    if (blockTime === null) blockTime = (await latestBlock(ctx.read)).timestamp;
    return blockTime;
  };
  const approvals = [
    {
      cycleId, leg: 'gas', step: `approve-permit2${suffix}`, kind: 'approval', cap: 100000n,
      build: async () => ((await allowance(ctx, montra, permit2)) >= amount ? null : buildApprove({ token: montra, spender: permit2, amount: MaxUint256 })),
    },
    {
      cycleId, leg: 'gas', step: `permit2-allow${suffix}`, kind: 'transfer', cap: 100000n,
      build: async () => {
        const timestamp = await firstBlockTime();
        const [amt, exp] = await callView(ctx.read, { to: permit2, iface: PERMIT2, fn: 'allowance', args: [ctx.wallet.address, montra, universalRouter] });
        if (BigInt(amt) >= amount && Number(exp) > timestamp + RENEW_UNDER_SEC) return null;
        return { to: permit2, data: PERMIT2.encodeFunctionData('approve', [montra, universalRouter, MAX_UINT160, timestamp + PERMIT_FOR_SEC]), value: 0n };
      },
    },
  ];
  // On a resume, approvals already on their way are settled first: the ceiling, a quote that fails
  // or reads 0 must not stop the leg while one is out (it would be left behind as an orphan).
  const settled = new Map();
  for (const s of approvals) if (await heldRow(ctx, s)) settled.set(s.step, await runStep(ctx, s));

  const hype = await hypeBalance(ctx);
  if (!ignoreCeiling && config.gasCeilingHype > 0 && hype >= parseEther(String(config.gasCeilingHype))) {
    return { skipped: true, reason: `the wallet already holds ${config.gasCeilingHype} HYPE or more (GAS_CEILING_HYPE)`, hype };
  }
  const path = gasPath(launch.montraPool, { fee: config.gasPoolFee, tickSpacing: config.gasPoolTickSpacing });
  const expectedOut = await quoteRoute(ctx.read, quoter, { currencyIn: montra, path, amountIn: amount });
  await refuseZeroQuote(ctx, { cycleId, leg: 'gas', step: `swap${suffix}` }, expectedOut);
  const slippageBps = Math.round(config.slippagePct * 100);
  const minOut = (expectedOut * BigInt(10000 - slippageBps)) / 10000n;
  await firstBlockTime();

  for (const s of approvals) if (!settled.has(s.step)) settled.set(s.step, await runStep(ctx, s));
  const erc20 = settled.get(approvals[0].step);
  const p2 = settled.get(approvals[1].step);
  const swapInput = encodeExactIn({ currencyIn: montra, path, amountIn: amount, minOut, currencyOut: ZeroAddress });
  const swap = await runStep(ctx, {
    cycleId, leg: 'gas', step: `swap${suffix}`, kind: 'trade', cap: 600000n,
    // Only a fresh build calls this (a first send, or a rebuild after a confirmed drop): a swap with
    // no price is never built. The block is read again right before the swap is built: the
    // approvals may have taken minutes, and a deadline from the first read could already be close.
    build: async () => {
      if (expectedOut === 0n) throw new LegError(ZERO_QUOTE);
      const { timestamp: now } = await latestBlock(ctx.read);
      return buildExecute({ universalRouter, swapInput, deadline: BigInt(now + 300) });
    },
  });
  return { skipped: false, amountIn: amount, expectedOut, minOut, swap, approvals: { erc20, permit2: p2 } };
}

module.exports = { sellForGas };
