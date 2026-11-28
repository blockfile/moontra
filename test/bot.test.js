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

test('I2: takeLock takes a free lock, and refuses a live one naming its host, pid and expiry', async () => {
  await bot.takeLock(repo, 'mine');
  assert.equal((await repo.getBotLock()).owner, 'mine');
  await repo.releaseBotLock('mine');
  const now = new Date();
  assert.equal(await repo.acquireBotLock('theirs', 180000, { now, host: 'otherhost', pid: 4242 }), true);
  const until = new Date(now.getTime() + 180000).toISOString();
  await assert.rejects(bot.takeLock(repo, 'mine'), (err) => {
    assert.equal(err.message, `another moontra bot holds the lock (host otherhost, pid 4242) until ${until}; stop it first`);
    return true;
  });
  assert.equal((await repo.getBotLock()).owner, 'theirs');
  await repo.releaseBotLock('theirs');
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
  const scheduler = { stop: () => calls.push('stop'), getState: () => ({ isRunning: sleeps < runningFor }) };
  const shutdown = bot.createShutdown({
    getScheduler: () => scheduler,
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

test('minor 6: shutdown stops the schedule, waits for the run in progress (logging), then releases the lock, closes and exits', async () => {
  const h = shutdownHarness({ runningFor: 3 });
  await h.shutdown('SIGTERM');
  assert.deepEqual(h.calls, ['stop', 'release me', 'server.close', 'db.close', 'exit 0']);
  assert.ok(h.logs.some((m) => /waiting for the run in progress/.test(m)), h.logs.join('\n'));
  assert.equal(h.warns.length, 0);
});

test('minor 6: a second signal does not start a second shutdown', async () => {
  const h = shutdownHarness({ runningFor: 2 });
  const a = h.shutdown('SIGINT');
  const b = h.shutdown('SIGINT');
  await Promise.all([a, b]);
  assert.equal(h.calls.filter((c) => c === 'stop').length, 1);
  assert.equal(h.calls.filter((c) => c.startsWith('exit')).length, 1);
  assert.equal(h.calls.filter((c) => c.startsWith('release')).length, 1);
});

test('minor 6: shutdown gives up waiting after 60 s, says so, and still releases the lock and exits', async () => {
  const h = shutdownHarness({ runningFor: Infinity });
  await h.shutdown('SIGTERM');
  assert.ok(h.time() >= 60000 && h.time() < 62000, `waited ${h.time()} ms`);
  assert.ok(h.warns.some((m) => /still in progress/.test(m)));
  assert.deepEqual(h.calls, ['stop', 'release me', 'server.close', 'db.close', 'exit 0']);
});
