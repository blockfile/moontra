'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, getAddress, toQuantity, zeroPadValue, ZeroAddress, Transaction } = require('ethers');
const { A, POOL, TEST_KEY, montraWorld, testConfig, testContext, memorySends, log } = require('../../test/helpers/montra');
const { fakeClock } = require('../../test/helpers/clock');
const { TOKEN } = require('../montra/abi');
const { createPusher, syncHolders, pushable, PUSH_CYCLE } = require('./pusher');
const { TRANSFER_TOPIC } = require('../chain/holders');

const wallet = new Wallet(TEST_KEY);
const E = 10n ** 18n;
const H = (n) => getAddress(`0x${String(n).padStart(40, '0')}`);
const CONTRACT = '0x6080604052';
const DELEGATED = `0xef0100${'ab'.repeat(20)}`;
const LAUNCH = 100;

// The repository the pusher uses, in memory: the chain modules' send ledger (with times), the
// holder index and the cycle list.
function pushRepo(clock, { cycles = [] } = {}) {
  const base = memorySends();
  const key = ({ cycleId, leg, step }) => `${cycleId}|${leg}|${step}`;
  const record = base.recordSend;
  const holders = new Set();
  let cursor = null;
  const went = ['signed', 'sent', 'mined', 'reverted'];
  return Object.assign(base, {
    cycles,
    async recordSend(r) { await record(r); base.rows.get(key(r)).at = new Date(clock.now()).toISOString(); },
    async getUnsettledSends() { return [...base.rows.values()].filter((r) => ['signed', 'sent'].includes(r.status) && !r.dry_run && r.raw); },
    async getUnfinishedCycles() { return this.cycles; },
    async addHolders(t, addrs) { let n = 0; for (const a of addrs) { const l = a.toLowerCase(); if (!holders.has(l)) { holders.add(l); n++; } } return n; },
    async getHolders() { return [...holders]; },
    async getHolderCursor() { return cursor; },
    async setHolderCursor(t, c) { cursor = c; },
    async countSendsSince({ cycleId, since }) { return [...base.rows.values()].filter((r) => r.cycle_id === cycleId && !r.dry_run && went.includes(r.status) && r.at >= since).length; },
    async getLastSend({ cycleId }) {
      const rows = [...base.rows.values()].filter((r) => r.cycle_id === cycleId && !r.dry_run && went.includes(r.status)).sort((a, b) => (a.at < b.at ? 1 : -1));
      return rows[0] || null;
    },
    holders,
  });
}

const transferLog = (to, block) => ({ address: A.moontra, topics: [TRANSFER_TOPIC, zeroPadValue(A.poolManager, 32), zeroPadValue(to, 32)], data: toQuantity(1n), blockNumber: toQuantity(block), removed: false });

// A Moontra token whose holders have earned `earned` (address -> raw MONTRA), sent to them by
// Transfer logs from LAUNCH on; pushRewards pays what each pushable holder has earned, less the 0.25%
// bounty, as RewardsPushed, and skips contracts.
// Every holder holds a million tokens unless `held` says otherwise.
function setup({ earned = {}, code = {}, held = {}, head = 500, cfg = {}, cycles = [], price = 0.02 } = {}) {
  const clock = fakeClock(1_800_000_000_000);
  const owed = new Map(Object.entries(earned).map(([a, v]) => [getAddress(a), v]));
  const holds = new Map(Object.entries(held).map(([a, v]) => [getAddress(a), v]));
  const recipients = [A.poolManager, ...owed.keys()];
  const world = montraWorld({
    wallet: wallet.address,
    now: clock.now,
    code,
    contracts: {
      [A.moontra]: { iface: TOKEN, fns: {
        poolId: () => [POOL.moontra],
        balanceOf: ([a]) => [holds.has(getAddress(a)) ? holds.get(getAddress(a)) : 1_000_000n * E],
        earned: ([a]) => [owed.get(getAddress(a)) || 0n],
      } },
    },
    effects: (rec) => {
      if (getAddress(rec.tx.to) !== A.moontra) return [];
      const p = TOKEN.parseTransaction({ data: rec.tx.data });
      if (p.name !== 'pushRewards') return [];
      const out = [];
      for (const h of p.args[0]) {
        const a = getAddress(h);
        const e = owed.get(a) || 0n;
        if (e === 0n) continue;
        if (!pushable((code[a]) || '0x')) { out.push(log(A.moontra, TOKEN, 'RewardsPushSkipped', [a, e])); continue; }
        owed.set(a, 0n);
        const bounty = (e * 25n) / 10_000n;
        out.push(log(A.moontra, TOKEN, 'RewardsPushed', [a, rec.from, e - bounty, bounty]));
      }
      return out;
    },
    extra: {
      eth_blockNumber: () => toQuantity(head),
      eth_getLogs: ([f]) => {
        const from = Number(BigInt(f.fromBlock)); const to = Number(BigInt(f.toBlock));
        return recipients.map((r, i) => transferLog(r, LAUNCH + i)).filter((l) => { const b = Number(BigInt(l.blockNumber)); return b >= from && b <= to; });
      },
    },
  });
  const repo = pushRepo(clock, { cycles });
  const config = testConfig({ pushEnabled: true, pushEveryMin: 3, pushMinUsd: 0.05, pushMaxPerDay: 400, pushMinHold: 100_000, pushBatch: 40, holdersFromBlock: null, ...cfg });
  const ctx = testContext({ world, wallet, repo, config, clock });
  const logs = [];
  const make = () => createPusher({ config, repo, chain: ctx, getPriceUsd: async () => price, getLaunchBlock: async () => LAUNCH, now: clock.now, sleep: async () => {}, log: (m) => logs.push(m), warn: (m) => logs.push(`WARN ${m}`) });
  return { world, repo, ctx, clock, owed, logs, pusher: make(), make };
}

const pushedTo = (world) => world.sent.map((s) => TOKEN.decodeFunctionData('pushRewards', s.tx.data)[0].map((a) => getAddress(a)));

test('pushes everyone owed PUSH_MIN_USD, biggest first, in one pushRewards send to the token', async () => {
  // At $0.02 a MONTRA, $0.05 is 2.5 MONTRA.
  const { world, repo, pusher, logs } = setup({
    earned: { [H(1)]: 10n * E, [H(2)]: 5n * E, [H(3)]: 1n * E, [H(4)]: 20n * E, [H(5)]: 3n * E },
    code: { [H(4)]: CONTRACT, [H(5)]: DELEGATED },
  });
  const r = await pusher.maybePush();
  assert.equal(world.sent.length, 1);
  assert.equal(getAddress(world.sent[0].tx.to), A.moontra);
  // H3 is owed $0.02, H4 is a contract (it claims for itself); H5 is a delegated wallet, paid.
  assert.deepEqual(pushedTo(world)[0], [H(1), H(2), H(5)]);
  assert.equal(r.pushed, true);
  assert.equal(r.holders, 3);
  assert.ok(Math.abs(r.amount - 18 * 0.9975) < 1e-9, String(r.amount));
  const row = [...repo.rows.values()].find((x) => x.cycle_id === PUSH_CYCLE);
  assert.equal(row.leg, 'push');
  assert.equal(row.status, 'mined');
  assert.match(logs.join('\n'), /pushed 17\.9550 MONTRA to 3 holder\(s\)/);
  assert.equal(repo.holders.size, 6, 'the pool and five holders were indexed from the Transfer logs');
});

test('nobody owed PUSH_MIN_USD: no send, and it says why', async () => {
  const { world, pusher } = setup({ earned: { [H(1)]: 1n * E } });
  const r = await pusher.maybePush();
  assert.equal(world.sent.length, 0);
  assert.equal(r.pushed, false);
  assert.match(r.reason, /no holder of 2 holding 100000\+ is owed \$0\.05 yet/);
  assert.match(pusher.getState().lastSkip.reason, /no holder/);
});

test('only holders of PUSH_MIN_HOLD (100,000) are pushed; a smaller holder\'s share waits in the token for them', async () => {
  const { world, pusher } = setup({
    earned: { [H(1)]: 10n * E, [H(2)]: 9n * E, [H(3)]: 8n * E },
    held: { [H(1)]: 100_000n * E, [H(2)]: 99_999n * E, [H(3)]: 0n },
  });
  await pusher.maybePush();
  assert.deepEqual(pushedTo(world)[0], [H(1)], 'exactly 100,000 is enough; 99,999 and a seller are not');
  assert.equal(pusher.getState().minHold, 100_000);
});

test('PUSH_MIN_HOLD=0 pushes any holder, and reads no balances', async () => {
  const { world, pusher } = setup({ earned: { [H(1)]: 10n * E, [H(2)]: 9n * E }, held: { [H(2)]: 1n }, cfg: { pushMinHold: 0 } });
  await pusher.maybePush();
  assert.deepEqual(pushedTo(world)[0], [H(1), H(2)]);
  const balanceReads = world.rpc.calls.filter((c) => c.method === 'eth_call' && c.params[0].data.startsWith(TOKEN.getFunction('balanceOf').selector));
  assert.equal(balanceReads.length, 0);
});

test('PUSH_BATCH caps a send; the biggest are paid first and the rest next time', async () => {
  const { world, pusher } = setup({ earned: { [H(1)]: 3n * E, [H(2)]: 9n * E, [H(3)]: 6n * E }, cfg: { pushBatch: 2 } });
  await pusher.maybePush();
  assert.deepEqual(pushedTo(world)[0], [H(2), H(3)]);
});

test('PUSH_EVERY_MIN paces pushes, from the ledger, so a restart keeps the pace', async () => {
  const { world, pusher, clock, owed, make } = setup({ earned: { [H(1)]: 10n * E } });
  await pusher.maybePush();
  owed.set(H(1), 10n * E);
  clock.advance(60_000);
  assert.match((await pusher.maybePush()).reason, /the last push was 60 s ago \(PUSH_EVERY_MIN is 3\)/);
  assert.match((await make().maybePush()).reason, /the last push was 60 s ago/, 'a new process reads the pace from the ledger');
  clock.advance(120_000);
  assert.equal((await pusher.maybePush()).pushed, true);
  assert.equal(world.sent.length, 2);
});

test('PUSH_MAX_PER_DAY stops pushing for the rest of the 24 h', async () => {
  const { world, pusher, clock, owed } = setup({ earned: { [H(1)]: 10n * E }, cfg: { pushEveryMin: 1, pushMaxPerDay: 1 } });
  await pusher.maybePush();
  owed.set(H(1), 10n * E);
  clock.advance(61_000);
  assert.match((await pusher.maybePush()).reason, /1 pushes in the last 24 h \(PUSH_MAX_PER_DAY is 1\)/);
  clock.advance(86_400_000);
  assert.equal((await pusher.maybePush()).pushed, true);
  assert.equal(world.sent.length, 2);
});

test('another held send or an unfinished cycle: no push (its nonce is not ours to take)', async () => {
  const held = setup({ earned: { [H(1)]: 10n * E } });
  await held.repo.recordSend({ cycleId: 7, leg: 'reward', step: 'transfer', status: 'sent', raw: '0x02', hash: '0xab', nonce: 0, dryRun: false });
  assert.match((await held.pusher.maybePush()).reason, /another send may still be on its way/);
  assert.equal(held.world.sent.length, 0);

  const busy = setup({ earned: { [H(1)]: 10n * E }, cycles: [{ id: 8, status: 'running' }] });
  assert.match((await busy.pusher.maybePush()).reason, /a cycle is unfinished/);
  assert.equal(busy.world.sent.length, 0);
});

test('an earlier push left on its way is settled first, re-sent as the same bytes, and counts for the pace', async () => {
  const { world, repo, pusher, ctx } = setup({ earned: { [H(1)]: 10n * E } });
  const fee = await ctx.read.call('eth_getBlockByNumber', ['latest', false]);
  const raw = await wallet.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: A.moontra, data: TOKEN.encodeFunctionData('pushRewards', [[H(1)]]), value: 0n, gasLimit: 300000n, maxPriorityFeePerGas: 0n, maxFeePerGas: BigInt(fee.baseFeePerGas) * 2n });
  const hash = Transaction.from(raw).hash;
  await repo.recordSend({ cycleId: PUSH_CYCLE, leg: 'push', step: '1', status: 'signed', raw, hash, nonce: 0, dryRun: false });
  const r = await pusher.maybePush();
  assert.equal(world.attempts[0].raw, raw, 'the identical bytes, never re-signed');
  assert.equal((await repo.findSend({ cycleId: PUSH_CYCLE, leg: 'push', step: '1' })).status, 'mined');
  assert.match(r.reason, /the last push was 0 s ago/);
  assert.equal(world.sent.length, 1);
});

test('no MONTRA price: no push', async () => {
  const { world, pusher } = setup({ earned: { [H(1)]: 10n * E }, price: null });
  assert.match((await pusher.maybePush()).reason, /MONTRA price unavailable/);
  assert.equal(world.sent.length, 0);
});

test('a dry run says what it would push and sends nothing', async () => {
  const { world, pusher, logs, repo } = setup({ earned: { [H(1)]: 10n * E }, cfg: { dryRun: true } });
  const r = await pusher.maybePush();
  assert.equal(r.dryRun, true);
  assert.equal(r.holders, 1);
  assert.equal(world.attempts.length, 0);
  assert.equal(repo.rows.size, 0);
  assert.match(logs.join('\n'), /dry run: would push 10\.0000 MONTRA \(\$0\.20\) to 1 holder\(s\)/);
});

test('PUSH_ENABLED=false or no token: nothing is read or sent', async () => {
  const off = setup({ earned: { [H(1)]: 10n * E }, cfg: { pushEnabled: false } });
  assert.match((await off.pusher.maybePush()).reason, /PUSH_ENABLED is false/);
  const none = setup({ earned: { [H(1)]: 10n * E }, cfg: { tokenAddress: null } });
  assert.match((await none.pusher.maybePush()).reason, /TOKEN_ADDRESS is blank/);
  assert.equal(off.world.sent.length + none.world.sent.length, 0);
});

test('syncHolders indexes recipients from the start block, a window at a time, and keeps a cursor', async () => {
  const calls = [];
  const logs = [transferLog(H(1), 150), transferLog(H(2), 260), transferLog(ZeroAddress, 270), transferLog(H(1), 380)];
  const read = {
    call: async (m, p) => {
      if (m === 'eth_blockNumber') return toQuantity(412); // safe head 400
      if (m === 'eth_getLogs') {
        const from = Number(BigInt(p[0].fromBlock)); const to = Number(BigInt(p[0].toBlock));
        calls.push([from, to]);
        return logs.filter((l) => { const b = Number(BigInt(l.blockNumber)); return b >= from && b <= to; });
      }
      throw new Error(m);
    },
  };
  const repo = pushRepo(fakeClock());
  const r = await syncHolders({ read, repo, token: A.moontra, fromBlock: 100, windowBlocks: 100 });
  assert.deepEqual(calls, [[100, 199], [200, 299], [300, 399], [400, 400]]);
  assert.deepEqual([...repo.holders].sort(), [H(1), H(2)].map((a) => a.toLowerCase()).sort(), 'the zero address is never a holder');
  assert.equal(r.caughtUp, true);
  assert.deepEqual(await repo.getHolderCursor(), { next: 401, from: 100 });
  calls.length = 0;
  await syncHolders({ read, repo, token: A.moontra, fromBlock: 100, windowBlocks: 100 });
  assert.deepEqual(calls, [], 'nothing new to read');
});

test('syncHolders with no start refuses rather than guessing', async () => {
  const read = { call: async () => toQuantity(412) };
  await assert.rejects(syncHolders({ read, repo: pushRepo(fakeClock()), token: A.moontra, fromBlock: null }), /HOLDERS_FROM_BLOCK/);
});

test('pushable: no code or an EIP-7702 delegation; any other code is a contract', () => {
  assert.equal(pushable('0x'), true);
  assert.equal(pushable(DELEGATED), true);
  assert.equal(pushable(CONTRACT), false);
  assert.equal(pushable(`0xef0100${'ab'.repeat(19)}`), false);
});

test('PUSH_MIN_USD=0 (the default): every holder of 100,000+ owed anything is pushed, however little', async () => {
  const { world, pusher, logs } = setup({
    earned: { [H(1)]: 10n * E, [H(2)]: 1n, [H(3)]: 5n * E, [H(4)]: 3n * E },
    held: { [H(4)]: 99_999n * E },
    cfg: { pushMinUsd: 0 },
  });
  const r = await pusher.maybePush();
  // H2 is owed 1 wei and is paid; H4 holds under 100,000 and is not.
  assert.deepEqual(pushedTo(world)[0], [H(1), H(3), H(2)]);
  assert.equal(r.holders, 3);
  assert.match(logs.join('\n'), /pushed 14\.9625 MONTRA to 3 holder\(s\)/);
});

test('PUSH_MIN_USD=0 needs no price: a push goes out even when Montra\'s price is unavailable', async () => {
  const { world, pusher } = setup({ earned: { [H(1)]: 10n * E }, cfg: { pushMinUsd: 0 }, price: null });
  assert.equal((await pusher.maybePush()).pushed, true);
  assert.equal(world.sent.length, 1);
});

test('PUSH_MIN_USD=0 with nobody owed anything: no send, and it says so', async () => {
  const { world, pusher } = setup({ earned: { [H(1)]: 0n }, cfg: { pushMinUsd: 0 } });
  assert.match((await pusher.maybePush()).reason, /no holder of 2 holding 100000\+ is owed anything yet/);
  assert.equal(world.sent.length, 0);
});
