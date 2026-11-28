'use strict';

process.env.DRY_RUN = 'true';
process.env.TOKEN_ADDRESS = '0x7a11000000000000000000000000000000007a11';

const test = require('node:test');
const assert = require('node:assert');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { EMPTY } = require('./rewards');

test('pre-launch, the rewarded total is null rather than zero', () => {
  // The site hides a null tile but renders a 0 as a real "nothing paid" claim.
  assert.strictEqual(EMPTY.totalRewarded, null);
});

test('the total sums real payouts and ignores simulated ones', async () => {
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  process.env.MONGODB_DB = 'moontra_rewards_test';
  for (const m of ['./../config', '../db/index', '../db/repository', './rewards']) {
    delete require.cache[require.resolve(m)];
  }
  const config = require('./../config');
  const db = require('../db');
  const repo = require('../db/repository');
  const { fetchRewards } = require('./rewards');

  await db.connect();
  const cycleId = await repo.createCycle({ dryRun: false });
  // Holders are paid MONTRA, and that is what the ledger records.
  const common = { cycleId, token: config.tokenAddress, rewardToken: config.quoteAddress, amountRaw: '1' };

  await repo.addDistribution({ ...common, amountUi: 2.5, transferSignature: `0x${'1'.repeat(64)}`, signature: `0x${'a'.repeat(64)}`, status: 'ok' });
  await repo.addDistribution({ ...common, amountUi: 1.5, transferSignature: `0x${'2'.repeat(64)}`, signature: `0x${'b'.repeat(64)}`, status: 'ok' });
  await repo.addDistribution({ ...common, amountUi: 99, transferSignature: 'dry_1', signature: 'dry_ka9f2x', status: 'ok' });
  await repo.addDistribution({ ...common, amountUi: 50, transferSignature: `0x${'4'.repeat(64)}`, signature: `0x${'d'.repeat(64)}`, status: 'failed' });

  const out = await fetchRewards();
  assert.strictEqual(out.totalRewarded, 4, 'only the two real, successful distributions count');

  await db.close();
  await mongod.stop();
});
