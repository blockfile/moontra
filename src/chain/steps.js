'use strict';
const { getAddress, toQuantity } = require('ethers');
const { decodeRevert } = require('../montra/errors');
const { SendError } = require('../send/sender');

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
    if (revert) throw new LegError(`the node says this send would fail: ${revert.name}`);
    throw new LegError(`could not estimate gas for this send: ${err && err.message}`);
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

// Whatever leaves runStep after a send may have gone out must leave the cycle unfinished.
function unfinished(err) {
  const e = err instanceof Error ? err : new Error(String(err));
  e.maybeSent = true;
  return e;
}

// A row that moved nothing: Montra refused the bytes, or they can never land (dropped).
const MOVED_NOTHING = new Set(['refused', 'dropped']);
const movedNothing = (row) => MOVED_NOTHING.has(row.status);

// Held bytes can never land once another transaction has taken their nonce. The count is read
// first and the receipt after it, so bytes of ours that landed are seen as landed, never dropped.
// Any read that fails is no verdict: the caller treats it as "may have gone out".
async function supersededBy(ctx, row) {
  if (row.nonce === null || row.nonce === undefined) return null;
  const count = Number(BigInt(await ctx.read.call('eth_getTransactionCount', [ctx.wallet.address, 'latest'])));
  if (count <= Number(row.nonce)) return null;
  const receipt = await ctx.read.call('eth_getTransactionReceipt', [row.hash]);
  return receipt ? null : { count };
}

async function runStep(ctx, { cycleId, leg, step, kind = 'trade', cap, build }) {
  const key = { cycleId, leg, step };
  const persist = (p) => ctx.repo.recordSend({ ...key, status: p.status, raw: p.raw, hash: p.hash, nonce: p.nonce, dryRun: Boolean(p.dryRun), from: ctx.wallet.address });
  const prior = await ctx.repo.findSend(key);
  const live = prior && !prior.dry_run;
  if (ctx.dryRun) {
    // A dry run must never write over a live row: it would hide a real send.
    if (live && !movedNothing(prior)) throw unfinished(new Error(`a live send exists for ${leg}/${step}; a dry run must not touch it`));
  } else if (live && !movedNothing(prior)) {
    if (prior.status === 'mined') {
      try {
        return { hash: prior.hash, receipt: await receiptOf(ctx, prior.hash), dryRun: false, resumed: true };
      } catch (err) { throw unfinished(err); }
    }
    if (prior.status === 'reverted') throw new LegError(`${leg}/${step} was mined but reverted (${prior.hash})`);
    if (!((prior.status === 'signed' || prior.status === 'sent') && prior.raw)) {
      throw unfinished(new LegError(`cannot tell whether ${leg}/${step} went out (status ${prior.status})`));
    }
    let gone;
    try { gone = await supersededBy(ctx, prior); } catch (err) { throw unfinished(err); }
    if (!gone) {
      try {
        const r = await ctx.sender.resend({ address: ctx.wallet.address, raw: prior.raw, hash: prior.hash, nonce: prior.nonce, kind, persist });
        return { hash: r.hash, receipt: r.receipt || null, dryRun: false, resumed: true };
      } catch (err) { throw unfinished(err); }
    }
    // Nothing moved: the leg is built afresh below, at a new nonce.
    const note = `dropped: the bytes ${prior.hash} at nonce ${prior.nonce} can never land; the account's mined count is ${gone.count} and they have no receipt`;
    try {
      await ctx.repo.recordSend({ ...key, status: 'dropped', hash: prior.hash, nonce: prior.nonce, dryRun: false, from: ctx.wallet.address, note });
    } catch (err) { throw unfinished(err); }
  }
  const body = await build();
  if (!body) return null;
  const gasLimit = await gasLimitFor(ctx, body, cap);
  try {
    const r = await ctx.sender.send({ wallet: ctx.wallet, tx: { ...body, gasLimit }, kind, persist });
    return { hash: r.hash, receipt: r.receipt || null, dryRun: Boolean(r.dryRun), resumed: false };
  } catch (err) {
    if (err instanceof SendError && !err.maybeSent) {
      await ctx.repo.recordSend({ ...key, status: 'refused', hash: err.hash || null, dryRun: ctx.dryRun, error: err.message, from: ctx.wallet.address });
      throw err;
    }
    throw unfinished(err);
  }
}

// A swap quoted at 0 has no price: refused before any of its sends, approvals included. A swap
// already on the ledger (a resume) is settled from that row instead, whatever the quote says now.
const ZERO_QUOTE = 'the quote for this swap is 0; not trading without a price';
async function refuseZeroQuote(ctx, swapKey, expectedOut) {
  if (expectedOut !== 0n) return;
  const row = await ctx.repo.findSend(swapKey);
  if (row && !row.dry_run && !movedNothing(row)) return;
  throw new LegError(ZERO_QUOTE);
}

module.exports = { runStep, ledgerSignature, findLogs, gasLimitFor, LegError, movedNothing, refuseZeroQuote, ZERO_QUOTE };
