'use strict';
const { TOKEN } = require('../montra/abi');
const { buildTransfer } = require('../montra/trade');
const { runStep, findLogs } = require('./steps');

// The holders' share: MONTRA to the Moontra token, then distribute(), which streams it to every
// holder over 3,600 s (docs 1463). Money under 1% of what is still streaming is parked by Montra
// for a later distribution: the transfer happened, and the row says so.
async function payHolders(ctx, { cycleId, launch, amount, suffix = '' }) {
  const token = launch.moontra.token;
  const transfer = await runStep(ctx, {
    cycleId, leg: 'reward', step: `transfer${suffix}`, kind: 'transfer', cap: 200000n,
    build: async () => buildTransfer({ token: ctx.config.quoteAddress, to: token, amount }),
  });
  const distribute = await runStep(ctx, {
    cycleId, leg: 'reward', step: `distribute${suffix}`, kind: 'trade', cap: 400000n,
    build: async () => ({ to: token, data: TOKEN.encodeFunctionData('distribute'), value: 0n }),
  });
  let received = null; let streaming = null; let periodFinish = null; let parked = null;
  if (distribute.receipt) {
    const [ev] = findLogs(distribute.receipt, { address: token, iface: TOKEN, event: 'RewardsDistributed' });
    if (ev && BigInt(ev.args.received) > 0n) {
      received = BigInt(ev.args.received);
      streaming = BigInt(ev.args.streaming);
      periodFinish = Number(ev.args.periodFinish);
      parked = false;
    } else {
      parked = true;
    }
  }
  return { amount, transfer, distribute, received, streaming, periodFinish, parked };
}

module.exports = { payHolders };
