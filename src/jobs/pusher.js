'use strict';
// Pushes holders' MONTRA from the Moontra token into their wallets.
//
// A cycle sends the holders' share to the token, which streams it to every holder by the second
// over an hour (docs 1463). It reaches a wallet only when someone calls the token's pushRewards for
// it (Montra's keepers do, once a share is worth about $0.40) or the holder claims. The pusher
// calls pushRewards itself, so holders are paid, and the site's payout board shows it, within
// minutes:
//   - once a minute (at :30, clear of the trigger tick at :00), under the cycle's run flag, so a
//     push never sends beside a cycle, a resume or a recovery;
//   - an earlier push left on its way is settled first, exactly as a resume would; any other held
//     send or an unfinished cycle means no push this minute (its nonce is not ours to take);
//   - at most every PUSH_EVERY_MIN minutes and PUSH_MAX_PER_DAY times in 24 h, counted from the
//     ledger, so a restart keeps the pace (Montra allows 600 non-trade sends a day);
//   - every holder of at least PUSH_MIN_HOLD tokens (the site's 100,000 minimum) who is owed
//     anything, biggest first, PUSH_BATCH a send; with PUSH_MIN_USD above 0, only those owed that
//     much at MONTRA's price (and then no price, no push). Only wallets with no code or an EIP-7702
//     delegation, the ones the token pays (a contract claims for itself). The token still credits
//     every holder pro rata, so a smaller holder's share waits in the token for them to claim.
// Each push is one send on the ledger (cycle 'push'), so a crash between signing and the receipt is
// settled on the next minute or tick like any other send. A dry run says what it would push and
// sends nothing.
const { formatUnits, parseUnits } = require('ethers');
const { TOKEN } = require('../montra/abi');
const { callMany } = require('../montra/call');
const { runStep, findLogs, settleSend } = require('../chain/steps');
const { readRecipients } = require('../chain/holders');

const PUSH_CYCLE = 'push'; // the ledger's cycle id for every push send
const DAY_MS = 86_400_000;
const WINDOW_BLOCKS = 10_000; // Montra's RPC: 10,000 blocks a query (docs 2194)
const SAFETY_BLOCKS = 12; // reads served by nodes a block apart (docs 2160)
const MAX_WINDOWS = 20; // a backfill catches up at most this many windows a minute
// Reads a holder at a time add up: 20 calls a request, 600 ms apart, stays near 30 a second, under
// a provider's per-second limit (QuickNode's plan: 50 a second, each call in a batch counted).
const READ_CHUNK = 20;
const READ_PAUSE_MS = 600;

// No code, or an EIP-7702 delegation (0xef0100 + address): the wallets pushRewards pays.
const pushable = (code) => code === '0x' || /^0xef0100[0-9a-f]{40}$/i.test(String(code));

/**
 * Brings the holder index up to a few blocks behind the head: every address the token was sent
 * to, from `fromBlock` (HOLDERS_FROM_BLOCK, else the launch block) on. Each window's addresses are
 * stored before the cursor moves past it.
 */
async function syncHolders({ read, repo, token, fromBlock, windowBlocks = WINDOW_BLOCKS, safetyBlocks = SAFETY_BLOCKS, maxWindows = MAX_WINDOWS, log = () => {} }) {
  const head = Number(BigInt(await read.call('eth_blockNumber', [])));
  const safe = head - safetyBlocks;
  let cursor = await repo.getHolderCursor(token);
  if (!cursor) {
    if (fromBlock === null || fromBlock === undefined) throw new Error('the holder index has no start: set HOLDERS_FROM_BLOCK to the token\'s launch block (Montra\'s API did not give it)');
    cursor = { next: fromBlock, from: fromBlock };
    await repo.setHolderCursor(token, cursor);
    log(`holder index for ${token} starts at block ${fromBlock}`);
  }
  let { next } = cursor;
  let added = 0;
  for (let w = 0; next <= safe && w < maxWindows; w++) {
    const to = Math.min(next + windowBlocks - 1, safe);
    const found = await readRecipients(read, { token, from: next, to });
    if (found.length) added += await repo.addHolders(token, found);
    next = to + 1;
    await repo.setHolderCursor(token, { next, from: cursor.from });
  }
  return { head, next, added, caughtUp: next > safe };
}

function createPusher({ config, repo, chain, getPriceUsd, getLaunchBlock = async () => null, now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), readChunk = READ_CHUNK, readPauseMs = READ_PAUSE_MS,
  log = (m) => console.log(`[moontra-bot] ${m}`), warn = (m) => console.warn(`[moontra-bot] ${m}`) }) {
  const reads = { chunk: readChunk, pauseMs: readPauseMs, sleep };
  const state = { lastPush: null, lastSkip: null, lastPushAt: null };
  const codes = new Map(); // address -> code, read once per process
  const ui = (raw) => Number(formatUnits(raw, config.quoteDecimals));
  const token = config.tokenAddress;

  const skip = (reason) => { state.lastSkip = { at: new Date(now()).toISOString(), reason }; return { pushed: false, reason }; };

  async function lastPushAt() {
    if (state.lastPushAt !== null) return state.lastPushAt;
    const row = await repo.getLastSend({ cycleId: PUSH_CYCLE });
    state.lastPushAt = row && row.at ? Date.parse(row.at) : null;
    return state.lastPushAt;
  }

  async function codesOf(addresses) {
    const missing = addresses.filter((a) => !codes.has(a));
    for (let i = 0; i < missing.length; i += readChunk) {
      if (i > 0) await sleep(readPauseMs);
      const chunk = missing.slice(i, i + readChunk);
      const out = await chain.read.batch(chunk.map((a) => ({ method: 'eth_getCode', params: [a, 'latest'] })));
      out.forEach((o, j) => { if (!o.error && typeof o.result === 'string') codes.set(chunk[j], o.result); });
    }
    return addresses.map((a) => codes.get(a));
  }

  // Who holds PUSH_MIN_HOLD, is owed anything (or PUSH_MIN_USD, if set) and can be pushed, biggest
  // first, PUSH_BATCH of them.
  const minHoldRaw = parseUnits(String(config.pushMinHold ?? 0), config.tokenDecimals ?? 18);
  const minUsd = config.pushMinUsd ?? 0;
  const enough = (earnedRaw, priceUsd) => earnedRaw > 0n && (minUsd === 0 || ui(earnedRaw) * priceUsd >= minUsd);
  async function planBatch(priceUsd) {
    const holders = await repo.getHolders(token);
    if (!holders.length) return { batch: [], considered: 0 };
    const earned = await callMany(chain.read, holders.map((a) => ({ to: token, iface: TOKEN, fn: 'earned', args: [a] })), reads);
    let owed = holders
      .map((address, i) => ({ address, earned: BigInt(earned[i][0]) }))
      .filter((x) => enough(x.earned, priceUsd))
      .sort((a, b) => (b.earned > a.earned ? 1 : b.earned < a.earned ? -1 : 0));
    if (minHoldRaw > 0n && owed.length) {
      await sleep(readPauseMs);
      const bal = await callMany(chain.read, owed.map((x) => ({ to: token, iface: TOKEN, fn: 'balanceOf', args: [x.address] })), reads);
      await sleep(readPauseMs);
      owed = owed.filter((x, i) => BigInt(bal[i][0]) >= minHoldRaw);
    }
    const code = await codesOf(owed.map((x) => x.address));
    const batch = owed.filter((x, i) => code[i] !== undefined && pushable(code[i])).slice(0, config.pushBatch);
    return { batch, considered: holders.length };
  }

  /** One minute's push, if one is due. Run it under the cycle's run flag (scheduler.exclusive). */
  async function maybePush() {
    if (!config.pushEnabled) return skip('PUSH_ENABLED is false');
    if (!token) return skip('TOKEN_ADDRESS is blank');

    // An earlier push left on its way is settled first; anything else held stops this one.
    const unsettled = await repo.getUnsettledSends();
    for (const row of unsettled.filter((r) => r.cycle_id === PUSH_CYCLE)) {
      if (chain.dryRun) return skip(`a live push may still be on its way (${row.hash}); a dry run leaves it alone`);
      state.lastPushAt = null; // the ledger decides the pace again
      try {
        const r = await settleSend(chain, row);
        log(`earlier push ${row.hash} ${r.dropped ? 'dropped (its nonce was taken); nothing moved' : 'settled'}`);
      } catch (err) {
        return skip(`an earlier push may still be on its way (${row.hash}): ${err.message}`);
      }
    }
    if (unsettled.some((r) => r.cycle_id !== PUSH_CYCLE)) return skip('another send may still be on its way; it settles first');
    if ((await repo.getUnfinishedCycles()).length) return skip('a cycle is unfinished; it settles first');

    const t = now();
    const last = await lastPushAt();
    if (last !== null && t - last < config.pushEveryMin * 60_000) return skip(`the last push was ${Math.round((t - last) / 1000)} s ago (PUSH_EVERY_MIN is ${config.pushEveryMin})`);
    const used = await repo.countSendsSince({ cycleId: PUSH_CYCLE, since: new Date(t - DAY_MS).toISOString() });
    if (used >= config.pushMaxPerDay) return skip(`${used} pushes in the last 24 h (PUSH_MAX_PER_DAY is ${config.pushMaxPerDay})`);

    const fromBlock = config.holdersFromBlock ?? await getLaunchBlock().catch(() => null);
    await syncHolders({ read: chain.read, repo, token, fromBlock, log });

    // The price is needed only for a USD minimum; otherwise it is only for the log.
    let priceUsd = null;
    try { priceUsd = await getPriceUsd(); } catch (err) { if (minUsd > 0) warn(`push: ${config.quoteSymbol} price unavailable: ${err.message}`); }
    const priced = typeof priceUsd === 'number' && Number.isFinite(priceUsd) && priceUsd > 0;
    if (minUsd > 0 && !priced) return skip(`${config.quoteSymbol} price unavailable; no push without one (PUSH_MIN_USD is ${minUsd})`);

    const { batch, considered } = await planBatch(priced ? priceUsd : 0);
    if (!batch.length) return skip(`no holder of ${considered} holding ${config.pushMinHold ?? 0}+ is owed ${minUsd > 0 ? `$${minUsd}` : 'anything'} yet`);
    const total = batch.reduce((s, x) => s + x.earned, 0n);
    const what = `${ui(total).toFixed(4)} ${config.quoteSymbol}${priced ? ` ($${(ui(total) * priceUsd).toFixed(2)})` : ''} to ${batch.length} holder(s)`;
    if (chain.dryRun) {
      log(`dry run: would push ${what}`);
      return { pushed: false, dryRun: true, holders: batch.length, amount: ui(total) };
    }

    let r;
    try {
      r = await runStep(chain, {
        cycleId: PUSH_CYCLE, leg: 'push', step: String(t), kind: 'trade',
        cap: 150_000n + 100_000n * BigInt(batch.length),
        build: async () => ({ to: token, data: TOKEN.encodeFunctionData('pushRewards', [batch.map((x) => x.address)]), value: 0n }),
      });
    } catch (err) {
      state.lastPushAt = null; // refused (nothing went out) or maybe sent: the ledger decides the pace
      throw err;
    }
    state.lastPushAt = t;
    const events = r && r.receipt ? findLogs(r.receipt, { address: token, iface: TOKEN, event: 'RewardsPushed' }) : [];
    const paid = events.reduce((s, e) => s + BigInt(e.args.amount), 0n);
    state.lastPush = { at: new Date(t).toISOString(), hash: r.hash, holders: events.length, amount: ui(paid) };
    log(`pushed ${ui(paid).toFixed(4)} ${config.quoteSymbol} to ${events.length} holder(s) (${r.hash})`);
    return { pushed: true, ...state.lastPush };
  }

  function getState() {
    return {
      enabled: config.pushEnabled, everyMin: config.pushEveryMin, minUsd: config.pushMinUsd, minHold: config.pushMinHold,
      maxPerDay: config.pushMaxPerDay, batch: config.pushBatch, lastPush: state.lastPush, lastSkip: state.lastSkip,
    };
  }

  return { maybePush, getState };
}

/**
 * Runs `run` on a cron (default every minute at :30), one at a time. A failure is warned once
 * while it repeats.
 */
function startPushTimer({ run, cronLib = require('node-cron'), schedule = '30 * * * * *', warn = (m) => console.warn(`[moontra-bot] ${m}`) }) {
  let running = null;
  let failing = null;
  let stopped = false;
  const tick = () => {
    if (stopped || running) return running;
    running = Promise.resolve()
      .then(run)
      .then(() => { failing = null; })
      .catch((err) => {
        if (failing !== err.message) warn(`push: ${err.message}`);
        failing = err.message;
      })
      .finally(() => { running = null; });
    return running;
  };
  const task = cronLib.schedule(schedule, tick);
  return { stop() { stopped = true; task.stop(); }, tick, busy: () => Boolean(running) };
}

module.exports = { createPusher, syncHolders, startPushTimer, pushable, PUSH_CYCLE };
