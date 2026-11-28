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
