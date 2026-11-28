'use strict';
const { getAddress } = require('ethers');
const { HOOK } = require('../montra/abi');
const { callView } = require('../montra/call');
const { runStep, findLogs, LegError } = require('./steps');

// The claimed amount, from the hook's own CreatorFeesClaimed(poolId, to, amount). Never a balance
// difference: MONTRA the wallet already holds must not be split.
function claimedAmount(receipt, { hook, poolId, to }) {
  const logs = findLogs(receipt, { address: hook, iface: HOOK, event: 'CreatorFeesClaimed' })
    .filter((l) => String(l.args.poolId).toLowerCase() === poolId && getAddress(l.args.to) === getAddress(to));
  if (!logs.length) throw new LegError('the claim was mined but the hook emitted no CreatorFeesClaimed for this pool and wallet');
  return logs.reduce((s, l) => s + BigInt(l.args.amount), 0n);
}

async function claim(ctx, { cycleId, launch, step = 'claim' }) {
  const { hook, poolId } = launch.moontra;
  const to = ctx.wallet.address;
  const data = HOOK.encodeFunctionData('claim', [poolId, to]);
  if (ctx.dryRun) {
    const [amount] = await callView(ctx.read, { to: hook, iface: HOOK, fn: 'claim', args: [poolId, to], from: to });
    const r = await runStep(ctx, { cycleId, leg: 'claim', step, kind: 'trade', cap: 300000n, build: async () => ({ to: hook, data, value: 0n }) });
    return { amount: BigInt(amount), hash: r.hash, dryRun: true, resumed: false };
  }
  const r = await runStep(ctx, { cycleId, leg: 'claim', step, kind: 'trade', cap: 300000n, build: async () => ({ to: hook, data, value: 0n }) });
  return { amount: claimedAmount(r.receipt, { hook, poolId, to }), hash: r.hash, dryRun: false, resumed: r.resumed };
}

module.exports = { claim, claimedAmount };
