'use strict';

// Decides when a cycle runs: the gauge is polled every POLL_SCHEDULE, and a cycle
// may only start on TRIGGER_SCHEDULE. By default the two are the same string
// (every minute), so every reading may fire.
//
// The gate is in dollars by default (TRIGGER_MODE=accumulation): a cycle fires
// once the claimable MONTRA is worth CLAIM_EVERY_USD ($20) at MONTRA's price
// from Montra's API, the cycle size the site states. TRIGGER_MODE=hype gates on
// HYPE (CLAIM_EVERY_HYPE), and token on an amount of MONTRA (CLAIM_EVERY_TOKENS).

const cron = require('node-cron');
const { formatUnits } = require('ethers');
const { claimableRaw } = require('../chain/launch');

const positive = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

/**
 * Pure: should this tick run a cycle?
 *
 * If the price is unavailable the answer is NO. Firing blind would empty the
 * escrow at an unknown value and pay gas to do it; holding costs nothing,
 * because unclaimed fees are not lost — they keep accruing and the next tick
 * tries again. Interval mode skips the price entirely, since it has no
 * threshold to compare against.
 *
 * TOKEN mode gates on the asset itself instead, and therefore needs no price at
 * all. That is its advantage, not a simplification: the hold above costs a whole
 * trigger interval every time the price source is unavailable, and 1 token is 1 token
 * whether or not anything can say what it is worth.
 *
 * ACCUMULATION mode (the default: the site says a cycle fires every $20) prices
 * the claimable MONTRA in dollars, and holds while the price is missing; checked
 * every minute, a hold costs a minute. HYPE mode prices it in HYPE, with both
 * prices from one answer of Montra's API, and holds while either is missing.
 *
 * @param {{claimableQuote:number, priceUsd:number|null, hypeUsd?:number|null, triggerMode:string,
 *           claimEveryUsd:number, claimEveryTokens:number, claimEveryHype?:number, symbol:string}} args
 * @returns {{fire: boolean, reason: string, usd: number|null}}
 */
function shouldFire({ claimableQuote, priceUsd, hypeUsd = null, triggerMode, claimEveryUsd, claimEveryTokens, claimEveryHype = 1, symbol = 'tokens' }) {
  if (!(claimableQuote > 0)) return { fire: false, reason: 'nothing claimable', usd: null };

  const priced = positive(priceUsd);
  // Computed in every mode because the site's gauge draws a dollar figure — but
  // only `accumulation` and `hype` let it decide anything.
  const opportunisticUsd = priced ? claimableQuote * priceUsd : null;

  if (triggerMode === 'hype') {
    if (!priced || !positive(hypeUsd)) {
      return { fire: false, reason: `${priced ? 'HYPE' : symbol} price unavailable — holding rather than claiming blind`, usd: opportunisticUsd };
    }
    const worth = opportunisticUsd / hypeUsd;
    const said = `${claimableQuote} ${symbol} is worth ${worth.toFixed(4)} HYPE`;
    if (worth < claimEveryHype) {
      return { fire: false, reason: `below the HYPE threshold (${said} < ${claimEveryHype} HYPE)`, usd: opportunisticUsd };
    }
    return { fire: true, reason: `HYPE threshold met (${said} >= ${claimEveryHype} HYPE)`, usd: opportunisticUsd };
  }

  if (triggerMode === 'token') {
    if (claimableQuote < claimEveryTokens) {
      return {
        fire: false,
        reason: `below the token threshold (${claimableQuote} < ${claimEveryTokens} ${symbol})`,
        usd: opportunisticUsd,
      };
    }
    return {
      fire: true,
      reason: `token threshold met (${claimableQuote} >= ${claimEveryTokens} ${symbol})`,
      usd: opportunisticUsd,
    };
  }

  if (triggerMode !== 'accumulation') {
    return { fire: true, reason: 'interval mode — firing on whatever has accrued', usd: null };
  }

  if (!priced) {
    return { fire: false, reason: `${symbol} price unavailable — holding rather than claiming blind`, usd: null };
  }

  const usd = opportunisticUsd;
  if (usd < claimEveryUsd) {
    return { fire: false, reason: `below the accumulation threshold ($${usd.toFixed(2)} < $${claimEveryUsd})`, usd };
  }
  return { fire: true, reason: `threshold met ($${usd.toFixed(2)} >= $${claimEveryUsd})`, usd };
}

/**
 * Pure: the threshold the gauge should draw, in the unit of the gate that fires.
 *
 * Token mode fires on a quote-token AMOUNT (1 MONTRA), so the gauge's dollar
 * threshold is that amount at today's price — not CLAIM_EVERY_USD, which token
 * mode never reads. Recording CLAIM_EVERY_USD there drew a bar that filled at
 * $100 while the bot kept waiting for 1 MONTRA (about $220): "full" long before any
 * payout could happen. Both units are recorded so a page can draw either.
 *
 * HYPE mode's threshold is CLAIM_EVERY_HYPE at HYPE's price, and in MONTRA at
 * MONTRA's: with a price missing, the figure it needs is null, never a guess.
 *
 * @returns {{thresholdUsd: number|null, thresholdQuote: number|null}}
 */
function gaugeThreshold({ triggerMode, claimEveryUsd, claimEveryTokens, claimEveryHype = 1, priceUsd, hypeUsd = null }) {
  const priced = positive(priceUsd);
  if (triggerMode === 'hype') {
    const thresholdUsd = positive(hypeUsd) ? claimEveryHype * hypeUsd : null;
    return { thresholdUsd, thresholdQuote: thresholdUsd !== null && priced ? thresholdUsd / priceUsd : null };
  }
  if (triggerMode === 'token') {
    return { thresholdUsd: priced ? claimEveryTokens * priceUsd : null, thresholdQuote: claimEveryTokens };
  }
  return { thresholdUsd: claimEveryUsd, thresholdQuote: priced ? claimEveryUsd / priceUsd : null };
}

/**
 * Pure: the cron tasks to register, given the two schedules.
 *
 * Normally two — a frequent gauge task that may never pay, and a rare trigger
 * task that may. When the two schedules are IDENTICAL that becomes one task,
 * because two tasks firing in the same second race for the `isRunning` flag and
 * whichever loses is dropped: half the trigger ticks would silently vanish and
 * the bot would look like it randomly skipped an hour. An operator who wants
 * "just check hourly" sets both keys to the same string, so this is the likely
 * mistake rather than a theoretical one.
 *
 * Throws on a cron string that is not one, naming the key at fault — there are
 * two of them now, and "Invalid schedule" would leave an operator guessing.
 * Refusing here means nothing is registered: a half-started bot, with the gauge
 * ticking and the trigger silently absent, fills forever and never pays out.
 *
 * @param {{pollSchedule: string, triggerSchedule: string}} schedules
 * @returns {{schedule: string, key: string, trigger: string, mayFire: boolean}[]}
 */
function planTasks({ pollSchedule, triggerSchedule }) {
  const tasks =
    pollSchedule === triggerSchedule
      ? [{ schedule: pollSchedule, key: 'POLL_SCHEDULE', trigger: 'poll', mayFire: true }]
      : [
          { schedule: pollSchedule, key: 'POLL_SCHEDULE', trigger: 'gauge', mayFire: false },
          { schedule: triggerSchedule, key: 'TRIGGER_SCHEDULE', trigger: 'trigger', mayFire: true },
        ];
  for (const t of tasks) {
    if (!cron.validate(t.schedule)) throw new Error(`Invalid ${t.key}: ${t.schedule}`);
  }
  return tasks;
}

/**
 * Pure: the gauge after a cycle finishes. The tank is empty again, and the
 * marker moves so the site knows a payout landed and resets its animation —
 * but ONLY for a cycle that actually distributed. A cycle that claimed nothing,
 * or a dry run that sent nothing, must not look like a distribution.
 */
function finishedGauge(cycle) {
  const paid = Boolean(cycle) && !cycle.dry_run && cycle.status === 'complete' && (cycle.quote_distributed || 0) > 0;
  return {
    collectedQuote: 0,
    collectedUsd: 0,
    status: 'collecting',
    ...(paid
      ? { lastDistributionId: String(cycle.id), lastDistributionAt: cycle.finished_at }
      : {}),
  };
}

/** Why a held send blocks new cycles: a recovery's send whose cycle is no longer running. */
const orphanReason = (s) => (s.cycle_id === 'push'
  ? `a push to holders may still be on its way (${s.hash}); it settles on the next tick`
  : `a recovery's send may have gone out (cycle ${s.cycle_id} ${s.leg}/${s.step}); run the same recovery again to settle it`);

/** Why no new cycle may start now, or null: an unfinished cycle, or an orphaned recovery send. */
async function holdReason(repo) {
  if ((await repo.getUnfinishedCycles()).length) return 'an earlier cycle is unfinished — waiting for a send that may have gone out to settle';
  const [orphan] = await repo.getOrphanedSends();
  return orphan ? orphanReason(orphan) : null;
}

const LOCK_LOST = 'this bot lost its lock to another moontra bot; it sends nothing until it is restarted';
const STOPPING = 'the bot is shutting down; nothing new starts';

// renewLock: async () => boolean, renewing the single-bot lock (repo.acquireBotLock); true while
// it is ours. Without one (tests) the lock is taken as held.
// getHypeUsd: async () => number, HYPE's USD; read only in hype mode.
function createRewardScheduler({ config, repo, cycle, chain, getPriceUsd, getHypeUsd = async () => null, readClaimable, renewLock = null, cronLib = cron, log = (m) => console.log(`[moontra-bot] ${m}`), warn = (m) => console.warn(`[moontra-bot] ${m}`) }) {
  const readRaw = readClaimable || ((launch) => claimableRaw(chain, launch));
  const hypeMode = config.triggerMode === 'hype';
  const state = { tasks: [], paused: false, isRunning: false, lastRunAt: null, lastResult: null, lastClaimable: null, lastPriceUsd: null, lastHypeUsd: null, lastClaimableUsd: null, lastTrigger: null, startedAt: null, lockLost: null, stopping: false };

  // Renews the lock; null while it is ours, else why nothing may be sent now. A renewal that
  // errors refuses this one attempt; a lock another bot holds is lost for good: the scheduler stops
  // and every send path refuses until this process is restarted. Once shutdown has begun nothing
  // renews it, so nothing can re-create a lock the shutdown released.
  async function keepLock() {
    if (state.stopping) return STOPPING;
    if (state.lockLost) return state.lockLost;
    if (!renewLock) return null;
    let ours;
    try { ours = await renewLock(); } catch (err) {
      const reason = `could not renew the bot lock (${err.message}); nothing is sent until it renews`;
      warn(reason);
      return reason;
    }
    if (ours) return null;
    state.lockLost = LOCK_LOST;
    stop();
    warn(`LOCK LOST — ${LOCK_LOST}. The schedule is stopped and POST /run and /recover refuse. Stop the other bot, then restart this one.`);
    return state.lockLost;
  }

  async function getClaimable() {
    if (!config.tokenAddress) return 0;
    const launch = await cycle.getLaunch();
    const fee = await cycle.checkRecipient();
    if (!fee.ok) warn(`Moontra's creator fees go to ${fee.actual}, not this wallet ${fee.expected}`);
    return Number(formatUnits(await readRaw(launch), config.quoteDecimals));
  }

  async function recordGauge(patch) {
    try { await repo.setDistributionState(patch); } catch (err) { warn(`gauge write failed: ${err.message}`); }
  }

  // An unfinished cycle is settled and resumed first; a new one never starts beside it, nor
  // beside a recovery's send that may have gone out (its nonce is not ours to take).
  // `resumed`: this tick already resumed, under the same run flag.
  async function runGuarded({ resumed = false } = {}) {
    if (state.stopping) return { held: true, reason: STOPPING };
    if (state.lockLost) return { held: true, reason: state.lockLost };
    if (!resumed) {
      await cycle.resumeUnfinished();
      await cycle.settleOrphans();
    }
    const reason = await holdReason(repo);
    if (reason) return { held: true, reason };
    const c = await cycle.run();
    state.lastResult = { id: c.id, status: c.status };
    // A dry run sent nothing: the public gauge keeps its real claimable, and no marker moves.
    if (!config.dryRun) await recordGauge(finishedGauge(c));
    return { cycle: c };
  }

  // Something an earlier run left: an unfinished cycle, or a recovery's send that may have gone out.
  async function pendingWork() {
    if ((await repo.getUnfinishedCycles()).length) return true;
    return (await repo.getOrphanedSends()).length > 0;
  }

  // Unfinished cycles are resumed, then orphaned sends settled (as a resume would; nothing else is
  // recorded), so a hold clears by itself once nothing is unsettled.
  async function resumeHeld() {
    try { await cycle.resumeUnfinished(); } catch (err) { warn(`resuming unfinished cycles failed: ${err.message}`); }
    try { await cycle.settleOrphans(); } catch (err) { warn(`settling orphaned sends failed: ${err.message}`); }
  }

  // Reads the claimable (re-checking the fee recipient) and its price, and writes the gauge.
  // `mayFire`: this tick may pay, so a gate that fires shows 'distributing' (a live payout only).
  async function readGauge(mayFire) {
    const claimable = await getClaimable();
    state.lastClaimable = claimable;
    let priceUsd = null;
    try { priceUsd = await getPriceUsd(); } catch (err) { warn(`${config.quoteSymbol} price unavailable: ${err.message}`); }
    state.lastPriceUsd = priceUsd;
    let hypeUsd = null;
    if (hypeMode) {
      try { hypeUsd = await getHypeUsd(); } catch (err) { warn(`HYPE price unavailable: ${err.message}`); }
      state.lastHypeUsd = hypeUsd;
    }
    const gates = { triggerMode: config.triggerMode, claimEveryUsd: config.claimEveryUsd, claimEveryTokens: config.claimEveryTokens, claimEveryHype: config.claimEveryHype };
    const gate = shouldFire({ claimableQuote: claimable, priceUsd, hypeUsd, ...gates, symbol: config.quoteSymbol });
    state.lastClaimableUsd = gate.usd;
    const priced = positive(priceUsd);
    const t = gaugeThreshold({ ...gates, priceUsd, hypeUsd });
    await recordGauge({
      collectedQuote: claimable, collectedUsd: priced ? claimable * priceUsd : gate.usd, priceUsd,
      // HYPE's price, so the public API can draw the meter in HYPE without a fetch of its own.
      ...(hypeMode ? { hypeUsd } : {}),
      thresholdUsd: t.thresholdUsd, thresholdQuote: t.thresholdQuote, triggerMode: config.triggerMode,
      // The claimable is real chain data in every mode; 'distributing' is shown only for a live payout.
      status: gate.fire && mayFire && !config.dryRun ? 'distributing' : 'collecting',
    });
    return { claimable, gate };
  }

  async function pollOnce(trigger, { mayFire = true } = {}) {
    const lockProblem = await keepLock(); // every tick, paused or not, renews the lock
    if (lockProblem) return { ran: false, reason: lockProblem };
    if (state.paused) {
      // Paused: the gauge and the recipient check go on (a stolen fee stream still shows within a
      // minute); nothing fires and nothing is resumed.
      const { claimable, gate } = await readGauge(false);
      return { ran: false, claimable, usd: gate.usd, reason: 'paused' };
    }
    if (mayFire && state.isRunning) { log(`${trigger} tick skipped — a cycle is already running`); return { ran: false, reason: 'cycle already running' }; }
    if (mayFire) state.isRunning = true;
    try {
      // Every tick (gauge or trigger) settles and resumes what an earlier run left, before anything
      // else, so a held cycle never waits for the trigger gate or a restart. A gauge tick takes the
      // run flag for it, and only when no run is in progress; it never starts a new cycle.
      let resumed = false;
      if (mayFire) {
        if (await pendingWork()) { await resumeHeld(); resumed = true; }
      } else if (!state.isRunning && (await pendingWork()) && !state.isRunning) {
        state.isRunning = true;
        try { await resumeHeld(); } finally { state.isRunning = false; }
      }
      const { claimable, gate } = await readGauge(mayFire);
      if (mayFire) state.lastTrigger = { at: new Date().toISOString(), fired: gate.fire, reason: gate.reason, usd: gate.usd };
      if (!gate.fire) {
        if (mayFire) log(`trigger tick held — ${gate.reason}`);
        return { ran: false, claimable, usd: gate.usd, reason: gate.reason };
      }
      if (!mayFire) return { ran: false, claimable, usd: gate.usd, reason: `${gate.reason} — waiting for the next trigger window` };
      state.lastRunAt = new Date().toISOString();
      const r = await runGuarded({ resumed });
      if (r.held) { await recordGauge({ status: 'collecting' }); return { ran: false, claimable, usd: gate.usd, reason: r.reason }; }
      return { ran: true, claimable, usd: gate.usd, cycle: r.cycle };
    } finally {
      if (mayFire) state.isRunning = false;
    }
  }

  // POST /run: no gate and no pause check, as in artificialneko-api.
  async function triggerNow() {
    if (state.stopping) return { skipped: true, reason: STOPPING };
    if (state.lockLost) return { skipped: true, reason: state.lockLost };
    if (state.isRunning) return { skipped: true, reason: 'cycle already running' };
    state.isRunning = true;
    try {
      const lockProblem = await keepLock(); // under the run flag, so nothing else starts meanwhile
      if (lockProblem) return { skipped: true, reason: lockProblem };
      state.lastRunAt = new Date().toISOString();
      if (!config.dryRun) await recordGauge({ status: 'distributing' });
      const r = await runGuarded();
      if (r.held) { await recordGauge({ status: 'collecting' }); return { skipped: true, reason: r.reason }; }
      return r.cycle;
    } finally {
      state.isRunning = false;
    }
  }

  function getState() {
    return {
      triggerMode: config.triggerMode, pollSchedule: config.pollSchedule, triggerSchedule: config.triggerSchedule,
      claimEveryHype: config.claimEveryHype, claimEveryUsd: config.claimEveryUsd, claimEveryTokens: config.claimEveryTokens,
      paused: state.paused, isRunning: state.isRunning, lastRunAt: state.lastRunAt, lastResult: state.lastResult,
      lastClaimable: state.lastClaimable, lastPriceUsd: state.lastPriceUsd, lastHypeUsd: state.lastHypeUsd, lastClaimableUsd: state.lastClaimableUsd,
      lastTrigger: state.lastTrigger, startedAt: state.startedAt, lockLost: state.lockLost, stopping: state.stopping,
    };
  }

  function start() {
    if (state.tasks.length || state.lockLost || state.stopping) return getState();
    const plan = planTasks({ pollSchedule: config.pollSchedule, triggerSchedule: config.triggerSchedule });
    state.startedAt = new Date().toISOString();
    state.tasks = plan.map((t) => cronLib.schedule(t.schedule, () => pollOnce(t.trigger, { mayFire: t.mayFire }).catch((err) => warn(`tick failed: ${err.message}`))));
    log(`scheduler started: ${config.triggerMode} mode, poll ${config.pollSchedule}, trigger ${config.triggerSchedule}`);
    return getState();
  }
  function stop() { for (const t of state.tasks) t.stop(); state.tasks = []; }
  // Shutdown's first step: from here on no tick, POST /run, recovery or renewal starts anything.
  // A run already in progress carries on; shutdown waits for it.
  function finalStop() { state.stopping = true; stop(); return getState(); }
  const pause = () => { state.paused = true; return getState(); };
  const resume = () => { state.paused = false; return getState(); };

  // Anything else that sends from the wallet (a leg recovery) runs under the cycle's run flag.
  async function exclusive(fn) {
    if (state.stopping) return { skipped: true, reason: STOPPING };
    if (state.lockLost) return { skipped: true, reason: state.lockLost };
    if (state.isRunning) return { skipped: true, reason: 'cycle already running' };
    state.isRunning = true;
    try {
      const lockProblem = await keepLock();
      if (lockProblem) return { skipped: true, reason: lockProblem };
      return await fn();
    } finally { state.isRunning = false; }
  }

  // renew: the tick's lock renewal, for bot.js's own 60 s timer (the lost-lock path included).
  return { start, stop, finalStop, pause, resume, triggerNow, pollOnce, getState, exclusive, renew: keepLock };
}

module.exports = { createRewardScheduler, planTasks, shouldFire, gaugeThreshold, finishedGauge, holdReason, orphanReason };
