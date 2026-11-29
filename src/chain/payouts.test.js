'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toQuantity } = require('ethers');
const { TOKEN } = require('../montra/abi');
const { fakeRpc } = require('../../test/helpers/fakeRpc');
const { readPayouts, PAYOUT_TOPICS } = require('./payouts');

const token = '0x7a11000000000000000000000000000000007a11';
const holder = '0x1111111111111111111111111111111111111111';
const keeper = '0x2222222222222222222222222222222222222222';
const E = 10n ** 18n;
const T0 = 1_800_000_000;

let seq = 0;
function log(name, args, { block, address = token, logIndex = 0, extra = {} } = {}) {
  const { data, topics } = TOKEN.encodeEventLog(TOKEN.getEvent(name), args);
  seq++;
  return { address, topics, data, blockNumber: toQuantity(block), logIndex: toQuantity(logIndex), transactionHash: `0x${String(seq).padStart(64, 'a')}`, removed: false, ...extra };
}

// A chain whose eth_getLogs answers from `logs` by range, address and topic0, like the node.
function chainWith(logs, { maxAnswer = Infinity } = {}) {
  return fakeRpc({
    eth_getLogs: ([f]) => {
      const from = Number(BigInt(f.fromBlock)); const to = Number(BigInt(f.toBlock));
      const want = new Set(f.topics[0]);
      const hits = logs.filter((l) => {
        const b = Number(BigInt(l.blockNumber));
        return b >= from && b <= to && l.address.toLowerCase() === f.address.toLowerCase() && want.has(l.topics[0]);
      });
      return hits.slice(0, maxAnswer);
    },
    eth_getBlockByNumber: ([n]) => ({ number: n, timestamp: toQuantity(T0 + Number(BigInt(n))) }),
  });
}

test('a push and a claim become one row each, in base units and as a plain decimal', async () => {
  const rpc = chainWith([
    log('RewardsPushed', [holder, keeper, 1234n * E / 1000n, 3n * E / 1000n], { block: 10, logIndex: 4 }),
    log('RewardsClaimed', [holder, 17n * 10n ** 10n], { block: 12 }),
  ]);
  const rows = await readPayouts(rpc, { token, from: 1, to: 20, decimals: 18 });
  assert.equal(rows.length, 2);
  const [push, claim] = rows;
  assert.deepEqual(
    { kind: push.kind, wallet: push.wallet, by: push.by, amountRaw: push.amountRaw, amount: push.amount, bountyRaw: push.bountyRaw, block: push.block, logIndex: push.logIndex },
    { kind: 'push', wallet: holder, by: keeper, amountRaw: String(1234n * E / 1000n), amount: '1.234', bountyRaw: String(3n * E / 1000n), block: 10, logIndex: 4 },
  );
  assert.equal(claim.kind, 'claim');
  assert.equal(claim.by, null);
  assert.equal(claim.amount, '0.00000017'); // never scientific notation, never rounded
  assert.equal(claim.at, new Date((T0 + 12) * 1000).toISOString());
});

test('a whole amount has no trailing ".0"', async () => {
  const rows = await readPayouts(chainWith([log('RewardsClaimed', [holder, 5n * E], { block: 3 })]), { token, from: 1, to: 9, decimals: 18 });
  assert.equal(rows[0].amount, '5');
});

test('asks only for the two payout events, from the token, over exactly the range given', async () => {
  const rpc = chainWith([]);
  await readPayouts(rpc, { token, from: 100, to: 199, decimals: 18 });
  const [q] = rpc.calls.filter((c) => c.method === 'eth_getLogs').map((c) => c.params[0]);
  assert.equal(q.address, token);
  assert.deepEqual(q.topics, [PAYOUT_TOPICS]);
  assert.deepEqual([q.fromBlock, q.toBlock], [toQuantity(100), toQuantity(199)]);
  assert.deepEqual(PAYOUT_TOPICS, ['RewardsPushed', 'RewardsClaimed'].map((e) => TOKEN.getEvent(e).topicHash));
});

test('skips a removed log, another contract\'s log and an event that is not a payout', async () => {
  const other = '0x3333333333333333333333333333333333333333';
  const rpc = fakeRpc({
    eth_getLogs: () => [
      log('RewardsClaimed', [holder, E], { block: 5, extra: { removed: true } }),
      log('RewardsClaimed', [holder, E], { block: 5, address: other }),
      log('RewardsDistributed', [E, E, 99n], { block: 5 }),
      log('RewardsClaimed', [holder, 2n * E], { block: 6 }),
    ],
    eth_getBlockByNumber: ([n]) => ({ timestamp: toQuantity(T0 + Number(BigInt(n))) }),
  });
  const rows = await readPayouts(rpc, { token, from: 1, to: 9, decimals: 18 });
  assert.deepEqual(rows.map((r) => r.amount), ['2']);
});

test('a range whose answer reaches the cap is split in halves, so no log is lost', async () => {
  const logs = Array.from({ length: 9 }, (_, i) => log('RewardsClaimed', [holder, BigInt(i + 1) * E], { block: i + 1 }));
  const rpc = chainWith(logs, { maxAnswer: 4 });
  const rows = await readPayouts(rpc, { token, from: 1, to: 9, decimals: 18, maxLogs: 4 });
  assert.deepEqual(rows.map((r) => r.block), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('one block holding the cap\'s worth of payouts refuses rather than drop any', async () => {
  const logs = Array.from({ length: 3 }, (_, i) => log('RewardsClaimed', [holder, E], { block: 7, logIndex: i }));
  await assert.rejects(readPayouts(chainWith(logs), { token, from: 7, to: 7, decimals: 18, maxLogs: 3 }), /block 7/);
});

test('a log that carries blockTimestamp needs no block read; the rest are read once per block, batched', async () => {
  const rpc = chainWith([
    log('RewardsClaimed', [holder, E], { block: 4, extra: { blockTimestamp: toQuantity(T0) } }),
    log('RewardsClaimed', [holder, E], { block: 8, logIndex: 0 }),
    log('RewardsClaimed', [holder, E], { block: 8, logIndex: 1 }),
  ]);
  const rows = await readPayouts(rpc, { token, from: 1, to: 9, decimals: 18 });
  assert.equal(rows[0].at, new Date(T0 * 1000).toISOString());
  const blockReads = rpc.calls.filter((c) => c.method === 'eth_getBlockByNumber').map((c) => c.params[0]);
  assert.deepEqual(blockReads, [toQuantity(8)]);
});

test('a block that cannot be read fails the read, rather than storing a payout with no time', async () => {
  const rpc = fakeRpc({
    eth_getLogs: () => [log('RewardsClaimed', [holder, E], { block: 8 })],
    eth_getBlockByNumber: () => null,
  });
  await assert.rejects(readPayouts(rpc, { token, from: 1, to: 9, decimals: 18 }), /block 8/);
});
