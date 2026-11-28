'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { startMongo } = require('../../test/helpers/mongo');
const { A, TEST_KEY, montraWorld, testConfig, testContext } = require('../../test/helpers/montra');
const { RpcError } = require('../rpc/client');

const wallet = new Wallet(TEST_KEY);
const E = 10n ** 18n;
let mongo; let db; let repo; let createCycle;

test.before(async () => {
  mongo = await startMongo('moontra_cycle_test');
  for (const m of ['../config', '../db/index', '../db/repository']) delete require.cache[require.resolve(m)];
  db = require('../db/index');
  repo = require('../db/repository');
  ({ createCycle } = require('./cycle'));
  await db.connect();
});
test.after(async () => { await db.close(); await mongo.stop(); });

function setup({ world: w = {}, cfg = {} } = {}) {
  const world = montraWorld({ wallet: wallet.address, claimable: 1000n * E, ...w });
  world.setBalance(A.montra, wallet.address, 0n);
  const config = testConfig(cfg);
  const chain = testContext({ world, wallet, repo, config });
  const cycle = createCycle({ config, repo, chain, log: () => {}, warn: () => {} });
  return { world, cycle, chain, config };
}
const names = (c) => c.steps.map((s) => s.name);
const step = (c, n) => c.steps.filter((s) => s.name === n).pop();

test('a live cycle claims, pays holders, burns, buys gas, in that order', async () => {
  const { world, cycle } = setup();
  const c = await cycle.run();
  assert.equal(c.status, 'complete');
  assert.deepEqual(names(c), ['claim', 'reward', 'buyback', 'gas', 'dev']);
  assert.equal(c.quote_claimed, 1000);
  assert.equal(c.quote_distributed, 700);
  assert.equal(c.quote_burned, 200);
  assert.equal(c.tokens_burned, 600); // the fake pool gives 3 Moontra per MONTRA
  assert.equal(c.quote_gas, 100);
  assert.equal(step(c, 'dev').status, 'skipped');
  assert.deepEqual(world.sent.map((s) => s.tx.to), [A.hook, A.montra, A.moontra, A.montra, A.router, A.montra, A.permit2, A.universalRouter]);
  const page = await repo.getDistributionPage(50);
  assert.ok(page.rows.some((r) => r.cycle_id === c.id && r.amount_ui === 700));
  assert.ok((await repo.getBurnPage(50)).rows.some((r) => r.cycle_id === c.id));
});

test('a dry run records everything, broadcasts nothing, and serves nothing publicly', async () => {
  const { world, cycle } = setup({ cfg: { dryRun: true } });
  const c = await cycle.run();
  assert.equal(c.dry_run, 1);
  assert.equal(c.status, 'complete');
  assert.equal(world.attempts.length, 0);
  assert.match(step(c, 'claim').signature, /^dry_0x/);
  assert.ok(!(await repo.getDistributionPage(50)).rows.some((r) => r.cycle_id === c.id));
  assert.ok(!(await repo.getBurnPage(50)).rows.some((r) => r.cycle_id === c.id));
});

test('a pool that no longer pays this wallet is refused before anything is sent', async () => {
  const { world, cycle } = setup({ world: { recipient: A.dead } });
  const c = await cycle.run();
  assert.equal(c.status, 'failed');
  assert.match(c.error, /not this wallet/);
  assert.equal(world.attempts.length, 0);
  assert.equal(cycle.lastFeeCheck().ok, false);
});

test('a wallet under GAS_RESERVE_HYPE is refused before anything is sent', async () => {
  const { world, cycle } = setup({ world: { hype: 10n ** 15n } }); // 0.001 < 0.01
  const c = await cycle.run();
  assert.equal(c.status, 'failed');
  assert.match(c.error, /GAS_RESERVE_HYPE/);
  assert.equal(world.attempts.length, 0);
});

test('nothing claimable: skipped, and no claim of zero is sent', async () => {
  const { world, cycle } = setup({ world: { claimable: 0n } });
  const c = await cycle.run();
  assert.equal(c.status, 'skipped');
  assert.equal(world.attempts.length, 0);
});

test('a failed burn leaves its share in the wallet; gas and dev still run; the cycle completes', async () => {
  const { world, cycle } = setup({ world: { onSend: (rec) => { if (rec.tx.to === A.router) throw new RpcError({ code: 3, message: 'execution reverted', data: require('../montra/abi').ALL_ERRORS.encodeErrorResult('TooLittleReceived', [1n, 2n]) }); } } });
  const c = await cycle.run();
  assert.equal(c.status, 'complete');
  assert.equal(step(c, 'buyback').status, 'failed');
  assert.equal(step(c, 'gas').status, 'ok');
  assert.equal(c.quote_burned, 0);
  assert.ok((await repo.getFailedLegs()).some((s) => s.cycle_id === c.id && s.name === 'buyback'));
});

test('a failed holders\' leg fails the cycle, and the other legs still run', async () => {
  const { cycle } = setup({ world: { onSend: (rec) => { if (rec.tx.to === A.moontra) throw new RpcError({ code: 3, message: 'execution reverted', data: require('../montra/abi').ALL_ERRORS.encodeErrorResult('ZeroAddress', []) }); } } });
  const c = await cycle.run();
  assert.equal(c.status, 'failed');
  assert.match(c.error, /holders/);
  assert.equal(step(c, 'buyback').status, 'ok');
});

test('a send that may have gone out leaves the cycle unfinished; resuming settles it without resending', async () => {
  let hold = true;
  const { world, cycle } = setup({ world: { onSend: (rec) => (hold && rec.tx.to === A.moontra ? { receipt: false } : null) } });
  const c1 = await cycle.run();
  assert.equal(c1.status, 'running');
  assert.equal(step(c1, 'error').detail.unsettled, true);
  hold = false;
  const pending = world.sent.find((s) => s.tx.to === A.moontra);
  world.land(pending.hash);
  world.state.hype = 0n; // a resumed cycle does not re-run the pre-checks: its claim already landed
  const [c2] = await cycle.resumeUnfinished();
  assert.equal(c2.id, c1.id);
  assert.equal(c2.status, 'complete');
  assert.equal(world.sent.filter((s) => s.tx.to === A.hook).length, 1); // claimed once
  assert.equal(world.sent.filter((s) => s.tx.to === A.moontra).length, 1); // distributed once
});

test('an interrupted dry-run cycle is abandoned on resume, not re-run', async () => {
  const { cycle } = setup({ cfg: { dryRun: true } });
  const id = await repo.createCycle({ dryRun: true });
  await cycle.resumeUnfinished();
  const c = await repo.getCycleWithSteps(id);
  assert.equal(c.status, 'failed');
  assert.match(c.error, /dry-run cycle interrupted/);
});

test('a dry-run process leaves a live unfinished cycle alone', async () => {
  const { cycle } = setup({ cfg: { dryRun: true } });
  const id = await repo.createCycle({ dryRun: false });
  await cycle.resumeUnfinished();
  const c = await repo.getCycleWithSteps(id);
  assert.equal(c.status, 'running');
  await repo.finishCycle(id, { status: 'failed', error: 'test cleanup' }); // keep later tests' unfinished list clean
});

test('retryLeg re-runs a failed burn with its recorded share and updates the totals', async () => {
  let refuse = true;
  const { world, cycle } = setup({ world: { onSend: (rec) => { if (refuse && rec.tx.to === A.router) throw new RpcError({ code: 3, message: 'execution reverted', data: require('../montra/abi').ALL_ERRORS.encodeErrorResult('TooLittleReceived', [1n, 2n]) }); } } });
  const c = await cycle.run();
  assert.equal(c.quote_burned, 0);
  refuse = false;
  const r = await cycle.retryLeg(c.id, 'burn');
  assert.equal(r.status, 'ok');
  assert.equal(r.cycle.quote_burned, 200);
  assert.ok(world.sent.some((s) => s.tx.to === A.router));
  await assert.rejects(cycle.retryLeg(c.id, 'burn'), /no failed buyback/);
});

test('a dev cut is forwarded when DEV_PAYOUT_ADDRESS is set', async () => {
  const { cycle } = setup({ cfg: { rewardPct: 60, devPct: 10, devPayoutAddress: A.dead } });
  const c = await cycle.run();
  assert.equal(step(c, 'dev').status, 'ok');
  assert.equal(step(c, 'dev').detail.amount, 100);
});
