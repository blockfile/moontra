'use strict';
const { buildTransfer } = require('../montra/trade');
const { runStep } = require('./steps');

// The dev cut is forwarded as MONTRA, as it is. Blank DEV_PAYOUT_ADDRESS: it stays in the wallet.
async function payDev(ctx, { cycleId, amount, to, suffix = '' }) {
  if (!to) return { skipped: true, reason: 'DEV_PAYOUT_ADDRESS not set — the dev cut stays in the wallet' };
  if (!(amount > 0n)) return { skipped: true, reason: 'the dev cut of this claim is zero' };
  const result = await runStep(ctx, {
    cycleId, leg: 'dev', step: `transfer${suffix}`, kind: 'transfer', cap: 200000n,
    build: async () => buildTransfer({ token: ctx.config.quoteAddress, to, amount }),
  });
  return { skipped: false, amount, to, result };
}

module.exports = { payDev };
