'use strict';
// Keeps the payouts collection in step with the chain. Each sync reads the token's payout logs
// (src/chain/payouts.js) from where the last one stopped, a window at a time, up to a few blocks
// behind the head; each window's rows are written before the cursor moves past it, and rows are
// keyed by (tx, log index), so a window read twice (a crash between the two writes) stores
// nothing new. It only reads: it never sends, so it runs on its own timer beside the cycles and
// needs neither the run flag nor the lock.
const { readPayouts } = require('../chain/payouts');

// Montra's RPC: 10,000 blocks a query (docs 2194), and reads served by nodes that can be a block
// apart (docs 2160), so the newest SAFETY_BLOCKS are left for a later sync.
const WINDOW_BLOCKS = 10_000;
const SAFETY_BLOCKS = 12;
// A backfill catches up at most this many windows a sync, so one sync stays short.
const MAX_WINDOWS = 20;

/**
 * One sync. `fromBlock` (PAYOUTS_FROM_BLOCK) is where an index with no cursor begins; without it
 * the index begins at the head, which is enough when the bot runs from before the first payout.
 * A `fromBlock` earlier than where the index began backfills from it.
 */
async function syncPayouts({ read, repo, token, decimals, fromBlock = null, windowBlocks = WINDOW_BLOCKS,
  safetyBlocks = SAFETY_BLOCKS, maxWindows = MAX_WINDOWS, log = () => {} }) {
  const head = Number(BigInt(await read.call('eth_blockNumber', [])));
  const safe = head - safetyBlocks;
  let cursor = await repo.getPayoutCursor(token);
  if (!cursor) {
    const start = fromBlock ?? Math.max(0, safe + 1);
    cursor = { next: start, from: start };
    await repo.setPayoutCursor(token, cursor);
    log(`payout index for ${token} starts at block ${start}${fromBlock === null ? ' (the head; set PAYOUTS_FROM_BLOCK to index earlier blocks)' : ''}`);
  } else if (fromBlock !== null && fromBlock < cursor.from) {
    cursor = { next: fromBlock, from: fromBlock };
    await repo.setPayoutCursor(token, cursor);
    log(`payout index for ${token} backfills from block ${fromBlock} (PAYOUTS_FROM_BLOCK)`);
  }
  let { next } = cursor;
  let written = 0;
  for (let windows = 0; next <= safe && windows < maxWindows; windows++) {
    const to = Math.min(next + windowBlocks - 1, safe);
    const rows = await readPayouts(read, { token, from: next, to, decimals });
    if (rows.length) written += await repo.upsertPayouts(token, rows);
    next = to + 1;
    await repo.setPayoutCursor(token, { next, from: cursor.from });
  }
  return { head, next, written, caughtUp: next > safe };
}

/**
 * Runs `sync` now and every `everyMs`, unref'd, one at a time. A failure is warned once while it
 * repeats (the cursor has not moved, so the next sync reads the same range again).
 */
function startPayoutSync({ sync, everyMs, setIntervalFn = setInterval, clearIntervalFn = clearInterval,
  warn = (m) => console.warn(`[moontra-bot] ${m}`), log = (m) => console.log(`[moontra-bot] ${m}`) }) {
  let running = null;
  let stopped = false;
  let failing = null;
  const tick = () => {
    if (stopped || running) return running;
    running = Promise.resolve()
      .then(sync)
      .then(() => {
        if (failing) log('payout index is reading again');
        failing = null;
      })
      .catch((err) => {
        if (failing !== err.message) warn(`payout index: ${err.message}; it reads the same blocks again next time`);
        failing = err.message;
      })
      .finally(() => { running = null; });
    return running;
  };
  const handle = setIntervalFn(tick, everyMs);
  if (handle && typeof handle.unref === 'function') handle.unref();
  tick();
  return {
    stop() { stopped = true; clearIntervalFn(handle); },
    tick,
    busy: () => Boolean(running),
    idle: () => running || Promise.resolve(),
  };
}

module.exports = { syncPayouts, startPayoutSync, WINDOW_BLOCKS, SAFETY_BLOCKS, MAX_WINDOWS };
