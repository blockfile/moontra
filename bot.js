'use strict';
const { randomBytes } = require('crypto');
const express = require('express');
const config = require('./src/config');
const db = require('./src/db');
const repo = require('./src/db/repository');
const { createChainContext } = require('./src/chain/context');
const { trustProblems } = require('./src/chain/launch');
const { createCycle } = require('./src/jobs/cycle');
const { createRewardScheduler, holdReason, planTasks } = require('./src/jobs/scheduler');
const { getQuotePrice, getTokenCard } = require('./src/services/montra');
const { syncPayouts, startPayoutSync } = require('./src/jobs/payouts');
const { createPusher, startPushTimer } = require('./src/jobs/pusher');
const { createOperatorRouter } = require('./src/routes/operator');

const log = (m) => console.log(`[moontra-bot] ${m}`);
const warn = (m) => console.warn(`[moontra-bot] ${m}`);

// The single-bot lease, renewed every LOCK_RENEW_MS on its own timer (and on every tick), so it
// never depends on POLL_SCHEDULE.
const LOCK_TTL_MS = 180_000;
const LOCK_RENEW_MS = 60_000;
// A lock held by another owner is watched this often, until LOCK_GRACE_MS past its expiry.
const LOCK_POLL_MS = 10_000;
const LOCK_GRACE_MS = 15_000;
// How long a shutdown waits for a run in progress (ecosystem.config.js gives pm2 a longer kill_timeout).
const SHUTDOWN_WAIT_MS = 60_000;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildApp(deps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());
  app.use('/', createOperatorRouter(deps));
  app.use((req, res) => res.status(404).json({ error: 'not found' }));
  // The operator API is local and keyed, so it says what went wrong.
  app.use((err, req, res, next) => res.status(500).json({ error: err.message })); // eslint-disable-line no-unused-vars
  return app;
}

const expiryOf = (l) => (l && l.expiresAt ? new Date(l.expiresAt).getTime() : null);
function refusal(held) {
  const l = held || {};
  const until = l.expiresAt ? new Date(l.expiresAt).toISOString() : 'unknown';
  return new Error(`another moontra bot holds the lock (host ${l.host ?? 'unknown'}, pid ${l.pid ?? 'unknown'}) until ${until}; stop it first`);
}

// One live bot per database and wallet: a second one would resume this one's running cycle and
// race it for the wallet's nonces. A lock another owner holds is watched until 15 s past its
// expiry: a live bot renews it within a minute (then this one refuses), a crashed bot's lock is
// never renewed (then this one takes it). Waiting, rather than exiting, keeps pm2 from giving up
// on restarts that would each be refused until the stale lock expired.
async function takeLock(store, owner, ttlMs = LOCK_TTL_MS, { now = Date.now, sleep = defaultSleep, log: say = log, pollMs = LOCK_POLL_MS, graceMs = LOCK_GRACE_MS } = {}) {
  const acquire = () => store.acquireBotLock(owner, ttlMs, { now: new Date(now()) });
  if (await acquire()) return;
  const held = await store.getBotLock();
  if (!held) { if (await acquire()) return; throw refusal(await store.getBotLock()); }
  const seen = expiryOf(held);
  say(`another moontra bot holds the lock (host ${held.host ?? 'unknown'}, pid ${held.pid ?? 'unknown'}) until ${new Date(seen).toISOString()}; waiting to see whether it is still renewed (until ${new Date(seen + graceMs).toISOString()})`);
  while (now() < seen + graceMs) {
    await sleep(pollMs);
    const cur = await store.getBotLock();
    if (!cur) { // released meanwhile: take it, unless another bot just did
      if (await acquire()) return;
      throw refusal(await store.getBotLock());
    }
    if (cur.owner !== held.owner || expiryOf(cur) !== seen) throw refusal(cur); // renewed: a live bot
  }
  // Not renewed through its expiry and the grace period: a dead bot's lock.
  if (await acquire()) return;
  throw refusal(await store.getBotLock());
}

// The lease's own renewal timer: every LOCK_RENEW_MS, unref'd so it never keeps the process
// alive. `renew` is the scheduler's (a lost lock takes its lost-lock path); shutdown stops it.
function startRenewal({ renew, everyMs = LOCK_RENEW_MS, setIntervalFn = setInterval, clearIntervalFn = clearInterval, warn: alarm = warn }) {
  const handle = setIntervalFn(() => Promise.resolve().then(renew).catch((err) => alarm(`lock renewal failed: ${err.message}`)), everyMs);
  if (handle && typeof handle.unref === 'function') handle.unref();
  return { stop: () => clearIntervalFn(handle) };
}

// SIGINT/SIGTERM. Once only: a second signal waits on the first. First nothing new may start
// (the scheduler's final stop, which also ends every lock renewal) and the renewal timer and the
// HTTP server are closed; a run in progress (a cycle, a resume, a recovery) then gets up to waitMs
// to finish, so its sends are settled rather than cut off; the lock is released last, then the
// database is closed.
function createShutdown({ getScheduler, getServer, getRenewer = () => null, getIndexer = () => null, getPushTimer = () => null, db: database, repo: store, owner, log: say = log, warn: alarm = warn,
  exit = (code) => process.exit(code), sleep = defaultSleep, now = Date.now,
  waitMs = SHUTDOWN_WAIT_MS, pollMs = 500, logEveryMs = 5000 }) {
  let done = null;
  return function shutdown(signal = 'shutdown') {
    if (done) { say(`${signal}: already shutting down`); return done; }
    done = (async () => {
      say(`${signal}: stopping; nothing new starts`);
      const scheduler = getScheduler();
      if (scheduler) scheduler.finalStop();
      const renewer = getRenewer();
      if (renewer) renewer.stop();
      // A push runs under the scheduler's run flag, so a push in progress is waited for below.
      const pushTimer = getPushTimer();
      if (pushTimer) pushTimer.stop();
      // The payout index only reads; a sync in flight is waited for so its writes finish.
      const indexer = getIndexer();
      if (indexer) indexer.stop();
      const server = getServer();
      if (server) server.close();
      const running = () => Boolean(scheduler && scheduler.getState().isRunning) || Boolean(indexer && indexer.busy());
      const deadline = now() + waitMs;
      let nextLog = now();
      while (running() && now() < deadline) {
        if (now() >= nextLog) {
          say(`waiting for the run in progress to finish before exiting (${Math.ceil((deadline - now()) / 1000)} s left)`);
          nextLog = now() + logEveryMs;
        }
        await sleep(pollMs);
      }
      if (running()) alarm(`a run is still in progress after ${Math.round(waitMs / 1000)} s; exiting anyway: its sends are on the ledger and the next start settles them`);
      try { await store.releaseBotLock(owner); } catch (err) { alarm(`could not release the bot lock: ${err.message}`); }
      try { await database.close(); } catch (err) { alarm(`closing the database failed: ${err.message}`); }
      exit(0);
    })();
    return done;
  };
}

function listen(app, port) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1');
    server.once('listening', () => resolve(server));
    server.once('error', reject);
  });
}

async function main() {
  // A bad schedule refuses before anything reads the network or the database: a half-started bot
  // that never fires is worse than one that does not start.
  planTasks({ pollSchedule: config.pollSchedule, triggerSchedule: config.triggerSchedule });
  const wallet = config.wallet; // throws here, before anything runs, if live without a key
  await db.connect();
  const owner = randomBytes(16).toString('hex');
  await takeLock(repo, owner);

  // Built before anything else, so the lease is renewed on its own timer from here on.
  const chain = createChainContext({ config, wallet, repo });
  const cycle = createCycle({ config, repo, chain, log, warn });
  const getPriceUsd = async () => (await getQuotePrice()).priceUsd;
  const getHypeUsd = async () => (await getQuotePrice()).hypeUsd; // the same cached answer
  const scheduler = createRewardScheduler({ config, repo, cycle, chain, getPriceUsd, getHypeUsd, renewLock: () => repo.acquireBotLock(owner, LOCK_TTL_MS), log, warn });
  const renewer = startRenewal({ renew: () => scheduler.renew() });
  const pusher = createPusher({ config, repo, chain, getPriceUsd, getLaunchBlock: async () => (await getTokenCard()).launchBlock, log, warn });

  let server = null;
  let indexer = null;
  let pushTimer = null;
  const shutdown = createShutdown({ getScheduler: () => scheduler, getServer: () => server, getRenewer: () => renewer, getIndexer: () => indexer, getPushTimer: () => pushTimer, db, repo, owner });
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  try {
    if (config.tokenAddress) {
      const launch = await cycle.getLaunch();
      const problems = await trustProblems(chain, launch);
      if (problems.length) {
        for (const p of problems) warn(`trust check: ${p}`);
        if (!config.dryRun) throw new Error('refusing to start live: the launch failed its trust checks (above)');
      }
      const fee = await cycle.checkRecipient();
      if (!fee.ok) warn(`Moontra's creator fees go to ${fee.actual}, not this wallet ${fee.expected}: every cycle will refuse`);
    } else {
      warn('TOKEN_ADDRESS is blank — the bot idles until Moontra launches');
    }
    if (config.walletIsEphemeral) warn('no WALLET_PRIVATE_KEY: a random dry-run wallet is in use, and the recipient check will fail');
    if (!config.apiKey) warn('API_KEY is blank: the operator API on 127.0.0.1 is open to anything on this machine');

    // The port is bound before the resume, which can wait minutes on a receipt: /status answers
    // meanwhile. The schedule starts too, so its ticks renew the lock; the resume holds the run
    // flag, so no tick, POST /run or recovery sends beside it.
    server = await listen(buildApp({ config, scheduler, cycle, chain, repo, getPriceUsd, pusher }), config.botPort);
    log(`operator API on 127.0.0.1:${config.botPort} · ${config.dryRun ? 'DRY RUN' : 'LIVE'} · wallet ${wallet.address}`);
    scheduler.start();

    if (config.tokenAddress) {
      // Holders' payouts, from the token's own logs, for the public GET /distributions. Read-only,
      // on its own timer: it never waits on a cycle, and a cycle never waits on it.
      indexer = startPayoutSync({
        sync: () => syncPayouts({ read: chain.read, repo, token: config.tokenAddress, decimals: config.quoteDecimals, fromBlock: config.payoutsFromBlock, log }),
        everyMs: config.payoutsSyncMs, log, warn,
      });

      const resumed = await scheduler.exclusive(async () => {
        const out = await cycle.resumeUnfinished();
        await cycle.settleOrphans(); // a recovery's send left on its way, settled as a resume would
        return out;
      });
      if (Array.isArray(resumed) && resumed.length) log(`resumed ${resumed.length} unfinished cycle(s): ${resumed.map((c) => `${c.id} ${c.status}`).join(', ')}`);
      // A held send blocks every new cycle until it settles; say so at start, not only per tick.
      const held = await holdReason(repo);
      if (held) warn(`no new cycle will start: ${held}`);

      // Holders' MONTRA pushed into their wallets (src/jobs/pusher.js), under the run flag, so it
      // never sends beside a cycle; nothing while paused.
      if (config.pushEnabled) {
        pushTimer = startPushTimer({
          run: async () => {
            if (scheduler.getState().paused) return;
            await scheduler.exclusive(() => pusher.maybePush());
          },
          warn,
        });
        log(`pushing holders' rewards: every ${config.pushEveryMin} min at most, to holders of ${config.pushMinHold}+ ${config.tokenSymbol} owed ${config.pushMinUsd > 0 ? `$${config.pushMinUsd}+` : 'anything'}, ${config.pushBatch} a send, ${config.pushMaxPerDay} sends a day at most`);
      }
    }
  } catch (err) {
    // A failed start: nothing may renew (or re-create) the lock once it is released.
    scheduler.finalStop();
    renewer.stop();
    if (pushTimer) pushTimer.stop();
    if (indexer) indexer.stop();
    if (server) server.close();
    await repo.releaseBotLock(owner).catch(() => {});
    throw err;
  }
}

if (require.main === module) {
  main().catch((err) => { console.error(`[moontra-bot] ${err.message}`); process.exit(1); });
}

module.exports = { buildApp, main, takeLock, startRenewal, createShutdown, LOCK_TTL_MS, LOCK_RENEW_MS, SHUTDOWN_WAIT_MS };
