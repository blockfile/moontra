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
const { getQuotePrice } = require('./src/services/montra');
const { createOperatorRouter } = require('./src/routes/operator');

const log = (m) => console.log(`[moontra-bot] ${m}`);
const warn = (m) => console.warn(`[moontra-bot] ${m}`);

// The single-bot lease: renewed on every scheduler tick, so it outlives a tick gap of up to 3 minutes.
const LOCK_TTL_MS = 180_000;
// How long a shutdown waits for a run in progress (ecosystem.config.js gives pm2 a longer kill_timeout).
const SHUTDOWN_WAIT_MS = 60_000;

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

// One live bot per database and wallet: a second one would resume this one's running cycle and
// race it for the wallet's nonces.
async function takeLock(store, owner, ttlMs = LOCK_TTL_MS) {
  if (await store.acquireBotLock(owner, ttlMs)) return;
  const held = (await store.getBotLock()) || {};
  const until = held.expiresAt ? new Date(held.expiresAt).toISOString() : 'unknown';
  throw new Error(`another moontra bot holds the lock (host ${held.host ?? 'unknown'}, pid ${held.pid ?? 'unknown'}) until ${until}; stop it first`);
}

// SIGINT/SIGTERM. Once only: a second signal waits on the first. The schedule stops at once; a run
// in progress (a cycle, a resume, a recovery) gets up to waitMs to finish, so its sends are
// settled rather than cut off; then the lock is released and the server and database closed.
function createShutdown({ getScheduler, getServer, db: database, repo: store, owner, log: say = log, warn: alarm = warn,
  exit = (code) => process.exit(code), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now,
  waitMs = SHUTDOWN_WAIT_MS, pollMs = 500, logEveryMs = 5000 }) {
  let done = null;
  return function shutdown(signal = 'shutdown') {
    if (done) { say(`${signal}: already shutting down`); return done; }
    done = (async () => {
      say(`${signal}: stopping the schedule`);
      const scheduler = getScheduler();
      if (scheduler) scheduler.stop();
      const running = () => Boolean(scheduler && scheduler.getState().isRunning);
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
      const server = getServer();
      if (server) server.close();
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

  let scheduler = null;
  let server = null;
  const shutdown = createShutdown({ getScheduler: () => scheduler, getServer: () => server, db, repo, owner });
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  try {
    const chain = createChainContext({ config, wallet, repo });
    const cycle = createCycle({ config, repo, chain, log, warn });
    const getPriceUsd = async () => (await getQuotePrice()).priceUsd;
    scheduler = createRewardScheduler({ config, repo, cycle, chain, getPriceUsd, renewLock: () => repo.acquireBotLock(owner, LOCK_TTL_MS), log, warn });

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
    server = await listen(buildApp({ config, scheduler, cycle, chain, repo, getPriceUsd }), config.botPort);
    log(`operator API on 127.0.0.1:${config.botPort} · ${config.dryRun ? 'DRY RUN' : 'LIVE'} · wallet ${wallet.address}`);
    scheduler.start();

    if (config.tokenAddress) {
      const resumed = await scheduler.exclusive(async () => {
        const out = await cycle.resumeUnfinished();
        await cycle.settleOrphans(); // a recovery's send left on its way, settled as a resume would
        return out;
      });
      if (Array.isArray(resumed) && resumed.length) log(`resumed ${resumed.length} unfinished cycle(s): ${resumed.map((c) => `${c.id} ${c.status}`).join(', ')}`);
      // A held send blocks every new cycle until it settles; say so at start, not only per tick.
      const held = await holdReason(repo);
      if (held) warn(`no new cycle will start: ${held}`);
    }
  } catch (err) {
    if (scheduler) scheduler.stop();
    if (server) server.close();
    await repo.releaseBotLock(owner).catch(() => {});
    throw err;
  }
}

if (require.main === module) {
  main().catch((err) => { console.error(`[moontra-bot] ${err.message}`); process.exit(1); });
}

module.exports = { buildApp, main, takeLock, createShutdown, LOCK_TTL_MS, SHUTDOWN_WAIT_MS };
