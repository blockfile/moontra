'use strict';
// What holders were actually paid, wallet by wallet, read from the Moontra token's own logs:
//   RewardsPushed(holder, by, amount, bounty)  a keeper paid a holder; `amount` is what reached the
//                                              holder, net of the pusher's bounty (docs 1911)
//   RewardsClaimed(holder, amount)             a holder claimed for itself
// The bot's ledger holds only the distributions that fund these (MONTRA sent to the token, then
// distribute()); the token streams them out and these events are each holder's share arriving.
const { formatUnits, getAddress, toQuantity } = require('ethers');
const { TOKEN } = require('../montra/abi');

const KINDS = { RewardsPushed: 'push', RewardsClaimed: 'claim' };
const PAYOUT_TOPICS = Object.keys(KINDS).map((name) => TOKEN.getEvent(name).topicHash);
// Montra's RPC answers at most 10,000 logs a query (docs 2194).
const MAX_LOGS = 10_000;

const plain = (raw, decimals) => {
  const s = formatUnits(raw, decimals);
  return s.endsWith('.0') ? s.slice(0, -2) : s;
};

// One query, split in halves while an answer reaches the cap: a capped answer may be cut short.
async function getLogs(read, { token, from, to, maxLogs }) {
  const logs = await read.call('eth_getLogs', [{ address: token, topics: [PAYOUT_TOPICS], fromBlock: toQuantity(from), toBlock: toQuantity(to) }]);
  if (!Array.isArray(logs)) throw new Error(`eth_getLogs for blocks ${from}-${to} did not answer with a list`);
  if (logs.length < maxLogs) return logs;
  if (from === to) throw new Error(`block ${from} holds ${logs.length} payout logs, the most one answer carries; not indexing it short`);
  const mid = Math.floor((from + to) / 2);
  return [...(await getLogs(read, { token, from, to: mid, maxLogs })), ...(await getLogs(read, { token, from: mid + 1, to, maxLogs }))];
}

function parse(log, token, decimals) {
  if (log.removed) return null;
  if (getAddress(log.address) !== getAddress(token)) return null;
  let ev;
  try { ev = TOKEN.parseLog({ topics: log.topics, data: log.data }); } catch { return null; }
  const kind = ev && KINDS[ev.name];
  if (!kind) return null;
  const amount = BigInt(ev.args.amount);
  return {
    kind,
    wallet: getAddress(ev.args.holder).toLowerCase(),
    by: kind === 'push' ? getAddress(ev.args.by).toLowerCase() : null,
    amountRaw: String(amount),
    amount: plain(amount, decimals),
    bountyRaw: kind === 'push' ? String(ev.args.bounty) : null,
    txHash: String(log.transactionHash).toLowerCase(),
    logIndex: Number(BigInt(log.logIndex)),
    block: Number(BigInt(log.blockNumber)),
    timestamp: log.blockTimestamp !== undefined && log.blockTimestamp !== null ? Number(BigInt(log.blockTimestamp)) : null,
  };
}

// Block timestamps for the blocks that need one, read once each, 50 to a batch (docs 2191).
async function blockTimes(read, blocks) {
  const times = new Map();
  for (let i = 0; i < blocks.length; i += 50) {
    const chunk = blocks.slice(i, i + 50);
    const out = await read.batch(chunk.map((n) => ({ method: 'eth_getBlockByNumber', params: [toQuantity(n), false] })));
    out.forEach((o, j) => {
      if (o.error || !o.result || o.result.timestamp === undefined) throw new Error(`could not read block ${chunk[j]}'s time${o.error ? `: ${o.error.message}` : ''}`);
      times.set(chunk[j], Number(BigInt(o.result.timestamp)));
    });
  }
  return times;
}

/** Every payout to a holder in blocks from..to, oldest first, each with its ISO time. */
async function readPayouts(read, { token, from, to, decimals, maxLogs = MAX_LOGS }) {
  const rows = (await getLogs(read, { token, from, to, maxLogs })).map((l) => parse(l, token, decimals)).filter(Boolean);
  const missing = [...new Set(rows.filter((r) => r.timestamp === null).map((r) => r.block))];
  const times = missing.length ? await blockTimes(read, missing) : new Map();
  return rows
    .map(({ timestamp, ...r }) => ({ ...r, at: new Date((timestamp ?? times.get(r.block)) * 1000).toISOString() }))
    .sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
}

module.exports = { readPayouts, PAYOUT_TOPICS, MAX_LOGS };
