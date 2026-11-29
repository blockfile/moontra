'use strict';
// bot.js's own startup and shutdown rules, against an in-memory Mongo. Nothing here starts the bot.
process.env.DRY_RUN = 'true';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('./helpers/mongo');

let mongo; let db; let repo; let bot;
test.before(async () => {
  mongo = await startMongo('moontra_bot_test');
  for (const m of ['../src/config', '../src/db/index', '../src/db/repository', '../bot']) delete require.cache[require.resolve(m)];
  db = require('../src/db/index');
  repo = require('../src/db/repository');
  bot = require('../bot');
  await db.connect();
});
test.after(async () => { await db.close(); await mongo.stop(); });

// wave 2 R3: a lock held by another owner is waited out while it is not renewed (a crashed bot's
// stale lock), and refused once it is seen renewed (a live bot).
function lockClock(start = Date.parse('2026-11-29T10:00:00.000Z')) {
  const c = { t: start, polls: 0, logs: [], onPoll: null };
  c.opts = {
    now: () => c.t,
    sleep: async (ms) => { c.t += ms; c.polls += 1; if (c.onPoll) await c.onPoll(c.polls, c.t); },
    log: (m) => c.logs.push(m),
  };
  return c;
}
const theirs = (t) => repo.acquireBotLock('theirs', 180000, { now: new Date(t), host: 'otherhost', pid: 4242 });

test('R3: takeLock takes a free lock at once', async () => {
  const c = lockClock();
  await bot.takeLock(repo, 'mine', 180000, c.opts);
  assert.equal((await repo.getBotLock()).owner, 'mine');
  assert.equal(c.polls, 0);
  await repo.releaseBotLock('mine');
});

test('R3: takeLock refuses a live holder once it sees the lock renewed, naming its host, pid and new expiry', async () => {
  const c = lockClock();
  const t0 = c.t;
  assert.equal(await theirs(t0), true);
  c.onPoll = async (n, t) => { if (n === 3) await theirs(t); }; // the live bot renews 30 s on
  await assert.rejects(bot.takeLock(repo, 'mine', 180000, c.opts), (err) => {
    assert.equal(err.message, `another moontra bot holds the lock (host otherhost, pid 4242) until ${new Date(t0 + 30000 + 180000).toISOString()}; stop it first`);
    return true;
  });
  assert.equal(c.logs.length, 1, 'logged once while waiting');
  assert.match(c.logs[0], /waiting/);
  assert.equal((await repo.getBotLock()).owner, 'theirs');
  await repo.releaseBotLock('theirs');
});

test('R3: takeLock waits out a lock that is not renewed (a crashed bot) and takes it 15 s past its expiry', async () => {
  const c = lockClock();
  const t0 = c.t;
  assert.equal(await theirs(t0), true);
  await bot.takeLock(repo, 'mine', 180000, c.opts);
  const l = await repo.getBotLock();
  assert.equal(l.owner, 'mine');
  assert.ok(c.t >= t0 + 180000 + 15000, `took it at +${(c.t - t0) / 1000} s`);
  assert.ok(c.t < t0 + 180000 + 15000 + 10000, 'within one poll of the deadline');
  assert.equal(new Date(l.expiresAt).getTime(), c.t + 180000, 'a fresh lease, on the same clock');
  assert.equal(c.logs.length, 1);
  await repo.releaseBotLock('mine');
});

test('R3: takeLock takes a lock its holder released while it waited', async () => {
  const c = lockClock();
  const t0 = c.t;
  assert.equal(await theirs(t0), true);
  c.onPoll = async (n) => { if (n === 2) await repo.releaseBotLock('theirs'); };
  await bot.takeLock(repo, 'mine', 180000, c.opts);
  assert.equal((await repo.getBotLock()).owner, 'mine');
  assert.equal(c.t, t0 + 20000);
  await repo.releaseBotLock('mine');
});

// final fixes minor 5: a bad cron string refuses before anything reads the network or the database

test('minor 5: bot.js with a bad POLL_SCHEDULE exits at once, before it connects to anything', () => {
  const { spawnSync } = require('child_process');
  const path = require('path');
  const os = require('os');
  const started = Date.now();
  // The database URI points at a closed port: a bot that connected first would wait out the
  // driver's 20 s server selection, not exit at once.
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bot.js')], {
    cwd: os.tmpdir(), // no .env is read from the repo
    env: { ...process.env, POLL_SCHEDULE: 'not a cron', TRIGGER_SCHEDULE: '0 * * * *', DRY_RUN: 'true', TOKEN_ADDRESS: '', WALLET_PRIVATE_KEY: '', MONGODB_URI: 'mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=20000' },
    encoding: 'utf8', timeout: 15000,
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /Invalid POLL_SCHEDULE: not a cron/);
  assert.ok(Date.now() - started < 10000, 'it did not wait on the database');
});

// final fixes minor 6: shutdown is guarded, waits for a run in progress, then releases the lock

function shutdownHarness({ runningFor = 0 } = {}) {
  const calls = []; const logs = []; const warns = [];
  let t = 0; let sleeps = 0;
  const scheduler = { finalStop: () => calls.push('finalStop'), getState: () => ({ isRunning: sleeps < runningFor }) };
  const shutdown = bot.createShutdown({
    getScheduler: () => scheduler,
    getRenewer: () => ({ stop: () => calls.push('renewer.stop') }),
    getServer: () => ({ close: () => calls.push('server.close') }),
    db: { close: async () => calls.push('db.close') },
    repo: { releaseBotLock: async (owner) => calls.push(`release ${owner}`) },
    owner: 'me',
    log: (m) => logs.push(m), warn: (m) => warns.push(m),
    exit: (code) => calls.push(`exit ${code}`),
    sleep: async (ms) => { sleeps += 1; t += ms; }, now: () => t,
  });
  return { shutdown, calls, logs, warns, time: () => t };
}

test('minor 6 / R3: shutdown stops everything new first, closes the server, waits for the run in progress (logging), then releases the lock last and exits', async () => {
  const h = shutdownHarness({ runningFor: 3 });
  await h.shutdown('SIGTERM');
  assert.deepEqual(h.calls, ['finalStop', 'renewer.stop', 'server.close', 'release me', 'db.close', 'exit 0']);
  assert.ok(h.logs.some((m) => /waiting for the run in progress/.test(m)), h.logs.join('\n'));
  assert.equal(h.warns.length, 0);
});

test('shutdown stops the payout index with the renewal, and waits for a sync in flight before closing the database', async () => {
  const calls = []; let t = 0; let sleeps = 0;
  const shutdown = bot.createShutdown({
    getScheduler: () => ({ finalStop: () => calls.push('finalStop'), getState: () => ({ isRunning: false }) }),
    getRenewer: () => ({ stop: () => calls.push('renewer.stop') }),
    getIndexer: () => ({ stop: () => calls.push('indexer.stop'), busy: () => sleeps < 2 }),
    getServer: () => ({ close: () => calls.push('server.close') }),
    db: { close: async () => calls.push('db.close') },
    repo: { releaseBotLock: async () => calls.push('release') },
    owner: 'me', log: () => {}, warn: () => {},
    exit: (code) => calls.push(`exit ${code}`),
    sleep: async (ms) => { sleeps += 1; t += ms; }, now: () => t,
  });
  await shutdown('SIGTERM');
  assert.deepEqual(calls, ['finalStop', 'renewer.stop', 'indexer.stop', 'server.close', 'release', 'db.close', 'exit 0']);
  assert.equal(sleeps, 2);
});

test('shutdown stops the push timer with the renewal; a push in progress holds the run flag, so it is waited for', async () => {
  const calls = []; let t = 0; let sleeps = 0;
  const shutdown = bot.createShutdown({
    getScheduler: () => ({ finalStop: () => calls.push('finalStop'), getState: () => ({ isRunning: sleeps < 2 }) }),
    getRenewer: () => ({ stop: () => calls.push('renewer.stop') }),
    getPushTimer: () => ({ stop: () => calls.push('pushTimer.stop') }),
    getServer: () => ({ close: () => calls.push('server.close') }),
    db: { close: async () => calls.push('db.close') },
    repo: { releaseBotLock: async () => calls.push('release') },
    owner: 'me', log: () => {}, warn: () => {},
    exit: (code) => calls.push(`exit ${code}`),
    sleep: async (ms) => { sleeps += 1; t += ms; }, now: () => t,
  });
  await shutdown('SIGTERM');
  assert.deepEqual(calls, ['finalStop', 'renewer.stop', 'pushTimer.stop', 'server.close', 'release', 'db.close', 'exit 0']);
  assert.equal(sleeps, 2);
});

test('minor 6: a second signal does not start a second shutdown', async () => {
  const h = shutdownHarness({ runningFor: 2 });
  const a = h.shutdown('SIGINT');
  const b = h.shutdown('SIGINT');
  await Promise.all([a, b]);
  assert.equal(h.calls.filter((c) => c === 'finalStop').length, 1);
  assert.equal(h.calls.filter((c) => c.startsWith('exit')).length, 1);
  assert.equal(h.calls.filter((c) => c.startsWith('release')).length, 1);
});

test('minor 6: shutdown gives up waiting after 60 s, says so, and still releases the lock and exits', async () => {
  const h = shutdownHarness({ runningFor: Infinity });
  await h.shutdown('SIGTERM');
  assert.ok(h.time() >= 60000 && h.time() < 62000, `waited ${h.time()} ms`);
  assert.ok(h.warns.some((m) => /still in progress/.test(m)));
  assert.deepEqual(h.calls, ['finalStop', 'renewer.stop', 'server.close', 'release me', 'db.close', 'exit 0']);
});

// final fixes wave 2 R3: the lease is renewed on its own 60 s timer, and shutdown is fenced

function fakeTimer() {
  const t = { fn: null, every: null, unrefs: 0, cleared: null };
  t.setIntervalFn = (fn, ms) => { t.fn = fn; t.every = ms; return { id: 'renewal', unref: () => { t.unrefs += 1; } }; };
  t.clearIntervalFn = (h) => { t.cleared = h; };
  return t;
}

test('R3: startRenewal renews every 60 s on an unref\'d timer, survives a failed renewal, and stops cleanly', async () => {
  const timer = fakeTimer();
  const warns = [];
  let calls = 0; let fail = false;
  const r = bot.startRenewal({ renew: async () => { calls += 1; if (fail) throw new Error('mongo down'); return null; }, setIntervalFn: timer.setIntervalFn, clearIntervalFn: timer.clearIntervalFn, warn: (m) => warns.push(m) });
  assert.equal(timer.every, 60000);
  assert.equal(bot.LOCK_RENEW_MS, 60000);
  assert.equal(timer.unrefs, 1, 'the timer never keeps the process alive');
  await timer.fn();
  fail = true;
  await timer.fn();
  await new Promise((done) => setImmediate(done));
  assert.equal(calls, 2);
  assert.ok(warns.some((m) => /lock renewal failed: mongo down/.test(m)));
  r.stop();
  assert.equal(timer.cleared.id, 'renewal');
});

const schedulerConfig = { tokenAddress: '0x7a11000000000000000000000000000000007a11', quoteDecimals: 18, quoteSymbol: 'MONTRA', triggerMode: 'accumulation', claimEveryUsd: 25, claimEveryTokens: 1000, pollSchedule: '* * * * *', triggerSchedule: '0 * * * *' };
const fakeCycle = (runs) => ({
  getLaunch: async () => ({}), checkRecipient: async () => ({ ok: true }), resumeUnfinished: async () => [], settleOrphans: async () => [],
  run: async () => { runs.push(1); return { id: 1, status: 'complete', quote_distributed: 0 }; },
});

test('R3: the renewal timer runs the lost-lock path when another bot holds the lock', async () => {
  const { createRewardScheduler } = require('../src/jobs/scheduler');
  assert.equal(await repo.acquireBotLock('other-bot', 180000, { host: 'h2', pid: 2 }), true);
  const stops = [];
  const scheduler = createRewardScheduler({ config: schedulerConfig, repo, cycle: fakeCycle([]), chain: {}, getPriceUsd: async () => 30, readClaimable: async () => 1n,
    renewLock: () => repo.acquireBotLock('this-bot', 180000), cronLib: { schedule: () => ({ stop: () => stops.push(1) }) }, log: () => {}, warn: () => {} });
  scheduler.start();
  const timer = fakeTimer();
  bot.startRenewal({ renew: () => scheduler.renew(), setIntervalFn: timer.setIntervalFn, clearIntervalFn: timer.clearIntervalFn, warn: () => {} });
  await timer.fn();
  await new Promise((done) => setImmediate(done));
  assert.match(scheduler.getState().lockLost, /lost its lock/);
  assert.equal(stops.length, 2, 'the schedule is stopped');
  assert.equal((await repo.getBotLock()).owner, 'other-bot');
  await repo.releaseBotLock('other-bot');
});

test('R3: a tick, a POST /run or a late renewal during shutdown starts nothing, and the lock stays released', async () => {
  const { createRewardScheduler } = require('../src/jobs/scheduler');
  const owner = 'shutting-down';
  assert.equal(await repo.acquireBotLock(owner, 180000), true);
  const runs = [];
  const scheduler = createRewardScheduler({ config: schedulerConfig, repo, cycle: fakeCycle(runs), chain: {}, getPriceUsd: async () => 30, readClaimable: async () => 10n ** 18n,
    renewLock: () => repo.acquireBotLock(owner, 180000), cronLib: { schedule: () => ({ stop: () => {} }) }, log: () => {}, warn: () => {} });
  scheduler.start();
  const timer = fakeTimer();
  const renewer = bot.startRenewal({ renew: () => scheduler.renew(), setIntervalFn: timer.setIntervalFn, clearIntervalFn: timer.clearIntervalFn, warn: () => {} });
  let release; let started;
  const inProgress = new Promise((r) => { started = r; });
  const busy = scheduler.exclusive(() => new Promise((r) => { release = r; started(); })); // a recovery in progress
  await inProgress;
  const calls = []; const during = {};
  let t = 0; let sleeps = 0;
  const shutdown = bot.createShutdown({
    getScheduler: () => scheduler, getRenewer: () => renewer,
    getServer: () => ({ close: () => calls.push('server.close') }),
    db: { close: async () => calls.push('db.close') }, repo, owner,
    log: () => {}, warn: () => {}, exit: (code) => calls.push(`exit ${code}`), now: () => t,
    sleep: async (ms) => {
      t += ms; sleeps += 1;
      if (sleeps === 1) {
        // While shutdown waits for the recovery: a tick, a POST /run and a late timer callback.
        during.serverClosed = calls.includes('server.close');
        during.tick = await scheduler.pollOnce('trigger', { mayFire: true });
        during.run = await scheduler.triggerNow();
        await timer.fn();
        release('done');
      }
    },
  });
  await shutdown('SIGTERM');
  assert.equal(await busy, 'done', 'the run in progress was let finish');
  assert.equal(during.serverClosed, true, 'the server was closed before the wait');
  assert.match(during.tick.reason, /shutting down/);
  assert.match(during.run.reason, /shutting down/);
  assert.equal(runs.length, 0, 'no cycle started');
  assert.equal(timer.cleared.id, 'renewal', 'the renewal timer was cleared');
  assert.deepEqual(calls, ['server.close', 'db.close', 'exit 0']);
  assert.equal(await repo.getBotLock(), null, 'released');
  // Nothing can re-create it afterwards: not a renewal, not a tick.
  await scheduler.renew();
  await scheduler.pollOnce('gauge', { mayFire: false });
  await timer.fn();
  await new Promise((done) => setImmediate(done));
  assert.equal(await repo.getBotLock(), null, 'still released');
});
