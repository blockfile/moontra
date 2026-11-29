'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toQuantity } = require('ethers');
const { TOKEN } = require('../montra/abi');
const { fakeRpc } = require('../../test/helpers/fakeRpc');
const { syncPayouts, startPayoutSync } = require('./payouts');

const token = '0x7a11000000000000000000000000000000007a11';
const holder = '0x1111111111111111111111111111111111111111';
const E = 10n ** 18n;

function claimAt(block, i = 0) {
  const { data, topics } = TOKEN.encodeEventLog(TOKEN.getEvent('RewardsClaimed'), [holder, BigInt(block) * E]);
  return { address: token, topics, data, blockNumber: toQuantity(block), logIndex: toQuantity(i), transactionHash: `0x${String(block).padStart(62, 'a')}${String(i).padStart(2, '0')}` };
}

function chain({ head, logs = [], failRange = null }) {
  const state = { head };
  const rpc = fakeRpc({
    eth_blockNumber: () => toQuantity(state.head),
    eth_getLogs: ([f]) => {
      const from = Number(BigInt(f.fromBlock)); const to = Number(BigInt(f.toBlock));
      if (failRange && from <= failRange[1] && to >= failRange[0]) throw new Error('node busy');
      return logs.filter((l) => { const b = Number(BigInt(l.blockNumber)); return b >= from && b <= to; });
    },
    eth_getBlockByNumber: ([n]) => ({ timestamp: toQuantity(1_800_000_000 + Number(BigInt(n))) }),
  });
  return { rpc, state, ranges: () => rpc.calls.filter((c) => c.method === 'eth_getLogs').map((c) => [Number(BigInt(c.params[0].fromBlock)), Number(BigInt(c.params[0].toBlock))]) };
}

function memRepo(cursor = null) {
  const rows = new Map();
  const writes = [];
  return {
    rows, writes,
    async getPayoutCursor() { return cursor && { ...cursor }; },
    async setPayoutCursor(t, c) { writes.push(['cursor', c.next]); cursor = { ...c }; },
    async upsertPayouts(t, rs) {
      writes.push(['rows', rs.length]);
      let n = 0;
      for (const r of rs) { const k = `${r.txHash}:${r.logIndex}`; if (!rows.has(k)) { rows.set(k, r); n++; } }
      return n;
    },
    cursor: () => cursor,
  };
}

const opts = (over = {}) => ({ token, decimals: 18, fromBlock: null, windowBlocks: 100, safetyBlocks: 10, maxWindows: 20, log: () => {}, ...over });

test('a first sync with no start block begins at the head and reads nothing older', async () => {
  const c = chain({ head: 1000, logs: [claimAt(500)] });
  const repo = memRepo();
  const said = [];
  const r = await syncPayouts({ read: c.rpc, repo, ...opts({ log: (m) => said.push(m) }) });
  assert.deepEqual(c.ranges(), []);
  assert.deepEqual(repo.cursor(), { next: 991, from: 991 });
  assert.equal(r.caughtUp, true);
  assert.match(said.join('\n'), /starts at block 991.*PAYOUTS_FROM_BLOCK/);
});

test('from a start block it reads window by window up to head minus the safety margin', async () => {
  const c = chain({ head: 360, logs: [claimAt(120), claimAt(255, 0), claimAt(255, 1), claimAt(349), claimAt(355)] });
  const repo = memRepo();
  const r = await syncPayouts({ read: c.rpc, repo, ...opts({ fromBlock: 100 }) });
  assert.deepEqual(c.ranges(), [[100, 199], [200, 299], [300, 350]]);
  assert.equal(repo.rows.size, 4); // block 355 is inside the safety margin, read on a later sync
  assert.deepEqual(repo.cursor(), { next: 351, from: 100 });
  assert.deepEqual(r, { head: 360, next: 351, written: 4, caughtUp: true });
});

test('the rows of a window are written before the cursor moves past it', async () => {
  const c = chain({ head: 300, logs: [claimAt(150)] });
  const repo = memRepo();
  await syncPayouts({ read: c.rpc, repo, ...opts({ fromBlock: 100 }) });
  const firstMove = repo.writes.findIndex(([k, v]) => k === 'cursor' && v > 150);
  const rowsWrite = repo.writes.findIndex(([k]) => k === 'rows');
  assert.ok(rowsWrite !== -1 && rowsWrite < firstMove, JSON.stringify(repo.writes));
});

test('a long backfill stops after maxWindows and the next sync carries on from there', async () => {
  const c = chain({ head: 1010, logs: [claimAt(150), claimAt(850)] });
  const repo = memRepo();
  const first = await syncPayouts({ read: c.rpc, repo, ...opts({ fromBlock: 100, maxWindows: 3 }) });
  assert.equal(first.caughtUp, false);
  assert.equal(repo.cursor().next, 400);
  const second = await syncPayouts({ read: c.rpc, repo, ...opts({ fromBlock: 100, maxWindows: 20 }) });
  assert.equal(second.caughtUp, true);
  assert.equal(repo.cursor().next, 1001);
  assert.equal(repo.rows.size, 2);
});

test('a failed read keeps what came before it and is read again next time', async () => {
  const c = chain({ head: 410, logs: [claimAt(150), claimAt(250)], failRange: [200, 299] });
  const repo = memRepo();
  await assert.rejects(syncPayouts({ read: c.rpc, repo, ...opts({ fromBlock: 100 }) }), /node busy/);
  assert.equal(repo.cursor().next, 200);
  assert.equal(repo.rows.size, 1);
  const healed = chain({ head: 410, logs: [claimAt(150), claimAt(250)] });
  await syncPayouts({ read: healed.rpc, repo, ...opts({ fromBlock: 100 }) });
  assert.deepEqual(healed.ranges()[0], [200, 299]);
  assert.equal(repo.rows.size, 2);
});

test('a start block earlier than where the index began backfills from it', async () => {
  const c = chain({ head: 510, logs: [claimAt(50), claimAt(450)] });
  const repo = memRepo({ next: 501, from: 400 });
  await syncPayouts({ read: c.rpc, repo, ...opts({ fromBlock: 0 }) });
  assert.equal(c.ranges()[0][0], 0);
  assert.deepEqual(repo.cursor(), { next: 501, from: 0 });
  assert.equal(repo.rows.size, 2);
});

test('a later start block than where the index began changes nothing', async () => {
  const c = chain({ head: 510 });
  const repo = memRepo({ next: 501, from: 100 });
  await syncPayouts({ read: c.rpc, repo, ...opts({ fromBlock: 300 }) });
  assert.deepEqual(repo.cursor(), { next: 501, from: 100 });
});

test('a head that went backwards (another node) reads nothing and keeps the cursor', async () => {
  const c = chain({ head: 400 });
  const repo = memRepo({ next: 501, from: 100 });
  const r = await syncPayouts({ read: c.rpc, repo, ...opts() });
  assert.deepEqual(c.ranges(), []);
  assert.equal(repo.cursor().next, 501);
  assert.equal(r.caughtUp, true);
});

// The timer.
function fakeTimer() {
  const t = { fn: null, cleared: false };
  return { t, setIntervalFn: (fn) => { t.fn = fn; return { unref() { t.unref = true; } }; }, clearIntervalFn: () => { t.cleared = true; } };
}

test('the timer runs a sync at once and then on each interval, never two at a time', async () => {
  const { t, setIntervalFn, clearIntervalFn } = fakeTimer();
  let release; let runs = 0;
  const sync = () => { runs++; return new Promise((r) => { release = r; }); };
  const turn = () => Promise.resolve(); // a sync starts on the next microtask
  const s = startPayoutSync({ sync, everyMs: 60_000, setIntervalFn, clearIntervalFn, warn: () => {} });
  assert.equal(s.busy(), true); // a shutdown waits for it
  await turn();
  assert.equal(runs, 1);
  assert.equal(t.unref, true);
  t.fn(); // the interval fires while the first is still running
  await turn();
  assert.equal(runs, 1);
  release();
  await s.idle();
  t.fn();
  await turn();
  assert.equal(runs, 2);
  release();
  s.stop();
  assert.equal(t.cleared, true);
  await s.idle();
  assert.equal(s.busy(), false);
  t.fn();
  await turn();
  assert.equal(runs, 2);
});

test('a failure is warned once while it repeats, and its recovery is said', async () => {
  const { t, setIntervalFn, clearIntervalFn } = fakeTimer();
  const warned = []; const said = [];
  let fail = true;
  const sync = async () => { if (fail) throw new Error('rpc down'); return { written: 0 }; };
  const s = startPayoutSync({ sync, everyMs: 1, setIntervalFn, clearIntervalFn, warn: (m) => warned.push(m), log: (m) => said.push(m) });
  await s.idle(); t.fn(); await s.idle(); t.fn(); await s.idle();
  assert.equal(warned.length, 1);
  assert.match(warned[0], /payout index.*rpc down/);
  fail = false;
  t.fn(); await s.idle();
  assert.match(said.join('\n'), /payout index is reading again/);
  s.stop();
});
