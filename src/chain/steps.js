'use strict';
const { getAddress, toQuantity } = require('ethers');
const { decodeRevert } = require('../montra/errors');

class LegError extends Error {
  constructor(message) { super(message); this.name = 'LegError'; }
}

// The ledger's name for a send: a dry run's hash is prefixed so that no public total or feed,
// which count only real 0x… hashes, can ever include it.
function ledgerSignature(r) {
  if (!r || !r.hash) return null;
  return r.dryRun ? `dry_${r.hash}` : r.hash;
}

// A live send's gas limit is the node's estimate plus 30% (docs 913). A dry run broadcasts
// nothing, and a later leg's estimate would revert for want of the funds a claim would have
// brought, so the cap stands in.
async function gasLimitFor(ctx, tx, cap) {
  if (ctx.dryRun) return cap;
  try {
    const est = BigInt(await ctx.read.call('eth_estimateGas', [{ from: ctx.wallet.address, to: tx.to, data: tx.data, value: toQuantity(tx.value || 0n) }]));
    return (est * 13n) / 10n;
  } catch (err) {
    const revert = decodeRevert(err && err.data);
    throw new LegError(`the node says this send would fail${revert ? `: ${revert.name}` : `: ${err.message}`}`);
  }
}

async function receiptOf(ctx, hash) {
  const r = await ctx.read.call('eth_getTransactionReceipt', [hash]);
  if (!r) throw new LegError(`no receipt for ${hash}`);
  return r;
}

function findLogs(receipt, { address, iface, event }) {
  const topic = iface.getEvent(event).topicHash;
  return ((receipt && receipt.logs) || [])
    .filter((l) => getAddress(l.address) === getAddress(address) && l.topics && l.topics[0] === topic)
    .map((l) => iface.parseLog({ topics: l.topics, data: l.data }));
}

async function runStep(ctx, { cycleId, leg, step, kind = 'trade', cap, build }) {
  const key = { cycleId, leg, step };
  const persist = (p) => ctx.repo.recordSend({ ...key, status: p.status, raw: p.raw, hash: p.hash, nonce: p.nonce, dryRun: Boolean(p.dryRun), from: ctx.wallet.address });
  const prior = await ctx.repo.findSend(key);
  if (prior && !prior.dry_run && !ctx.dryRun) {
    if (prior.status === 'mined') return { hash: prior.hash, receipt: await receiptOf(ctx, prior.hash), dryRun: false, resumed: true };
    if (prior.status === 'reverted') throw new LegError(`${leg}/${step} was mined but reverted (${prior.hash})`);
    if ((prior.status === 'signed' || prior.status === 'sent') && prior.raw) {
      const r = await ctx.sender.resend({ address: ctx.wallet.address, raw: prior.raw, hash: prior.hash, nonce: prior.nonce, kind, persist });
      return { hash: r.hash, receipt: r.receipt || null, dryRun: false, resumed: true };
    }
  }
  const body = await build();
  if (!body) return null;
  const gasLimit = await gasLimitFor(ctx, body, cap);
  try {
    const r = await ctx.sender.send({ wallet: ctx.wallet, tx: { ...body, gasLimit }, kind, persist });
    return { hash: r.hash, receipt: r.receipt || null, dryRun: Boolean(r.dryRun), resumed: false };
  } catch (err) {
    if (!err.maybeSent) await ctx.repo.recordSend({ ...key, status: 'refused', hash: err.hash || null, dryRun: ctx.dryRun, error: err.message, from: ctx.wallet.address });
    throw err;
  }
}

module.exports = { runStep, ledgerSignature, findLogs, gasLimitFor, LegError };
