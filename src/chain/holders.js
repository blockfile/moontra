'use strict';
// Every address that received the token in a range of blocks, from its Transfer logs: the
// pusher's candidates. An address that has since sold everything stays a candidate; the token's
// earned() says what it is owed, so it costs one read, never a send.
const { id, getAddress, toQuantity, ZeroAddress } = require('ethers');

const TRANSFER_TOPIC = id('Transfer(address,address,uint256)');
// Montra's RPC answers at most this many logs a query (docs 2194); a full answer may be cut short.
const MAX_LOGS = 10_000;

async function getLogs(read, { token, from, to, maxLogs }) {
  const logs = await read.call('eth_getLogs', [{ address: token, topics: [TRANSFER_TOPIC], fromBlock: toQuantity(from), toBlock: toQuantity(to) }]);
  if (!Array.isArray(logs)) throw new Error(`eth_getLogs for blocks ${from}-${to} did not answer with a list`);
  if (logs.length < maxLogs) return logs;
  if (from === to) throw new Error(`block ${from} holds ${logs.length} transfer logs, the most one answer carries; not indexing it short`);
  const mid = Math.floor((from + to) / 2);
  return [...(await getLogs(read, { token, from, to: mid, maxLogs })), ...(await getLogs(read, { token, from: mid + 1, to, maxLogs }))];
}

/** The distinct addresses that received `token` in blocks from..to, checksummed. */
async function readRecipients(read, { token, from, to, maxLogs = MAX_LOGS }) {
  const out = new Set();
  for (const l of await getLogs(read, { token, from, to, maxLogs })) {
    if (l.removed || !l.topics || l.topics[0] !== TRANSFER_TOPIC || !l.topics[2]) continue;
    if (getAddress(l.address) !== getAddress(token)) continue;
    const to2 = getAddress(`0x${l.topics[2].slice(26)}`);
    if (to2 !== ZeroAddress) out.add(to2);
  }
  return [...out];
}

module.exports = { readRecipients, TRANSFER_TOPIC, MAX_LOGS };
