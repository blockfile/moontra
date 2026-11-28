'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { startMongo } = require('../../test/helpers/mongo');
const { A, TEST_KEY, montraWorld, testConfig, testContext } = require('../../test/helpers/montra');
const { RpcError } = require('../rpc/client');
const { ALL_ERRORS, ROUTER } = require('../montra/abi');
const { createChainContext } = require('../chain/context');
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { fakeClock } = require('../../test/helpers/clock');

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

function setup({ world: w = {}, cfg = {}, clock = fakeClock() } = {}) {
  const world = montraWorld({ wallet: wallet.address, claimable: 1000n * E, ...w });
  world.setBalance(A.montra, wallet.address, 0n);
  const config = testConfig(cfg);
  const chain = testContext({ world, wallet, repo, config, clock });
  const cycle = createCycle({ config, repo, chain, log: () => {}, warn: () => {} });
  return { world, cycle, chain, config, clock };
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

const isTransfer = (rec) => rec.tx.to === A.montra && rec.tx.data.startsWith('0xa9059cbb');
const revertWith = (name, args = []) => new RpcError({ code: 3, message: 'execution reverted', data: ALL_ERRORS.encodeErrorResult(name, args) });
const byId = (list, id) => list.find((c) => c.id === id);

// A second process on the same world, with its own read path (so a read can be made to fail).
function setupWith({ world, cfg = {}, handlers = {}, clock = fakeClock() }) {
  const config = testConfig(cfg);
  const chain = createChainContext({ config, wallet, repo, read: overlayRpc(world.rpc, handlers), sendRpc: world.rpc, sleep: clock.sleep, now: clock.now });
  return { chain, clock, cycle: createCycle({ config, repo, chain, log: () => {}, warn: () => {} }) };
}

test('reward transfer mined, distribute refused: the holders\' share is in the token, parked, never re-sent', async () => {
  const { world, cycle } = setup({ world: { onSend: (rec) => { if (rec.tx.to === A.moontra) throw revertWith('ZeroAddress'); } } });
  const c = await cycle.run();
  assert.equal(c.status, 'complete');
  const r = step(c, 'reward');
  assert.equal(r.status, 'ok');
  assert.equal(r.detail.parked, true);
  assert.equal(r.detail.receivedRaw, null);
  assert.match(r.detail.distributeError, /./);
  const transfer = await repo.findSend({ cycleId: c.id, leg: 'reward', step: 'transfer' });
  assert.equal(transfer.status, 'mined');
  assert.equal(r.detail.transferSignature, transfer.hash);
  assert.ok((await repo.getDistributionPage(50)).rows.some((d) => d.cycle_id === c.id && d.signature === transfer.hash));
  assert.equal(c.quote_distributed, 700);
  await assert.rejects(cycle.retryLeg(c.id, 'reward'), /no failed reward/);
  assert.equal(world.sent.filter((x) => isTransfer(x) && x.tx.data.includes(A.moontra.slice(2).toLowerCase())).length, 1);
});

test('reward transfer refused: the leg and cycle fail, and retryLeg pays holders once, clearing the error', async () => {
  let refuse = true;
  const { world, cycle } = setup({ world: { onSend: (rec) => { if (refuse && isTransfer(rec)) throw revertWith('ZeroAddress'); } } });
  const c = await cycle.run();
  assert.equal(c.status, 'failed');
  assert.equal(step(c, 'reward').status, 'failed');
  refuse = false;
  const r = await cycle.retryLeg(c.id, 'reward');
  assert.equal(r.status, 'ok');
  assert.equal(r.cycle.status, 'complete');
  assert.equal(r.cycle.error, null);
  assert.equal(r.cycle.quote_distributed, 700);
  assert.equal((await repo.findSend({ cycleId: c.id, leg: 'reward', step: 'transfer#2' })).status, 'mined');
  assert.equal((await repo.findSend({ cycleId: c.id, leg: 'reward', step: 'distribute#2' })).status, 'mined');
  assert.equal(world.state.toToken, 0n);
});

test('a held burn swap is settled on resume, never failed by a flaky read and never re-sent', async () => {
  let hold = true; let flaky = false;
  const { world, cycle } = setup({ world: {
    onSend: (rec) => (hold && rec.tx.to === A.router ? { receipt: false } : null),
    contracts: { [A.router]: { iface: ROUTER, fns: { quoteExactIn: ([, , amountIn]) => { if (flaky) throw new Error('fetch failed'); return [BigInt(amountIn) * 3n]; } } } },
  } });
  const c1 = await cycle.run();
  assert.equal(c1.status, 'running');
  hold = false;
  world.land(world.sent.find((s) => s.tx.to === A.router).hash);
  flaky = true;
  const c2 = byId(await cycle.resumeUnfinished(), c1.id);
  assert.equal(c2.status, 'running');
  assert.ok(!c2.steps.some((s) => s.name === 'buyback' && s.status === 'failed'));
  assert.match(c2.note, /\(0x[0-9a-f]{64}\)/); // the note names the pending swap
  flaky = false;
  const c3 = byId(await cycle.resumeUnfinished(), c1.id);
  assert.equal(c3.status, 'complete');
  assert.equal(step(c3, 'buyback').status, 'ok');
  assert.equal(world.sent.filter((s) => s.tx.to === A.router).length, 1);
});

test('a restart after the claim whose reads fail leaves the cycle running, and a working process finishes it', async () => {
  let hold = true;
  const { world, cycle } = setup({ world: { onSend: (rec) => (hold && rec.tx.to === A.moontra ? { receipt: false } : null) } });
  const c1 = await cycle.run();
  assert.equal(c1.status, 'running');
  hold = false;
  world.land(world.sent.find((s) => s.tx.to === A.moontra).hash);
  const lens = A.lens.toLowerCase();
  const broken = setupWith({ world, handlers: { eth_call: (params, next) => { if (String(params[0].to).toLowerCase() === lens) throw new Error('fetch failed'); return next(); } } });
  const c2 = byId(await broken.cycle.resumeUnfinished(), c1.id);
  assert.equal(c2.status, 'running');
  assert.ok(c2.steps.some((s) => s.name === 'error'));
  assert.match(c2.note, /stopped after the claim/);
  const working = setupWith({ world });
  const c3 = byId(await working.cycle.resumeUnfinished(), c1.id);
  assert.equal(c3.status, 'complete');
  assert.equal(world.sent.filter((s) => s.tx.to === A.hook).length, 1);
});

test('a gas swap held across a restart is settled, not skipped, when the ceiling is reached meanwhile', async () => {
  let hold = true;
  const { world, cycle } = setup({ cfg: { gasCeilingHype: 5 }, world: { onSend: (rec) => (hold && rec.tx.to === A.universalRouter ? { receipt: false } : null) } });
  const c1 = await cycle.run();
  assert.equal(c1.status, 'running');
  hold = false;
  world.land(world.sent.find((s) => s.tx.to === A.universalRouter).hash);
  world.state.hype = 10n * E; // over the configured ceiling now
  const c2 = byId(await cycle.resumeUnfinished(), c1.id);
  assert.equal(c2.status, 'complete');
  assert.equal(step(c2, 'gas').status, 'ok');
  assert.equal(world.sent.filter((s) => s.tx.to === A.universalRouter).length, 1);
});

test('retryLeg is refused in a dry-run process', async () => {
  const { cycle } = setup({ world: { onSend: (rec) => { if (rec.tx.to === A.router) throw revertWith('TooLittleReceived', [1n, 2n]); } } });
  const c = await cycle.run();
  assert.equal(step(c, 'buyback').status, 'failed');
  const dry = setup({ cfg: { dryRun: true } });
  await assert.rejects(dry.cycle.retryLeg(c.id, 'burn'), /DRY_RUN=false/);
});

test('a live burn whose receipt has no Transfer to the dead address records no tokens bought', async () => {
  const world = montraWorld({ wallet: wallet.address, claimable: 1000n * E });
  world.setBalance(A.montra, wallet.address, 0n);
  const strip = { eth_getTransactionReceipt: async (p, next) => { const r = await next(); return r && { ...r, logs: r.logs.filter((l) => l.address.toLowerCase() !== A.moontra.toLowerCase()) }; } };
  const { cycle } = setupWith({ world, handlers: strip });
  const c = await cycle.run();
  assert.equal(c.status, 'complete');
  const b = step(c, 'buyback');
  assert.equal(b.status, 'ok');
  assert.equal(b.detail.tokensBought, null);
  assert.equal(b.detail.boughtRaw, null);
  assert.equal(b.detail.boughtFromLog, false);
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

// A receipt for a send the node mined but reverted.
const revertWhen = (world, pick) => ({ eth_getTransactionReceipt: async (p, next) => {
  const r = await next();
  const rec = world.sent.find((s) => s.hash === p[0]);
  return r && rec && pick(rec) ? { ...r, status: '0x0' } : r;
} });

test('a reverted claim moved nothing: the cycle finishes failed, and the next cycle runs', async () => {
  const world = montraWorld({ wallet: wallet.address, claimable: 1000n * E });
  world.setBalance(A.montra, wallet.address, 0n);
  let revert = true;
  const p = setupWith({ world, handlers: revertWhen(world, (rec) => revert && rec.tx.to === A.hook) });
  const c1 = await p.cycle.run();
  assert.equal(c1.status, 'running');
  world.state.claimable = 1000n * E; // the fake applied the claim's effects; a real revert leaves the fees claimable
  const settled = c1.status === 'running' ? byId(await p.cycle.resumeUnfinished(), c1.id) : c1;
  assert.equal(settled.status, 'failed');
  assert.equal((await repo.getUnfinishedCycles()).filter((c) => c.id === c1.id).length, 0);
  revert = false;
  const second = setupWith({ world });
  const c2 = await second.cycle.run();
  assert.equal(c2.status, 'complete');
});

test('a claim that mined with no readable CreatorFeesClaimed log is held, with a note that says so', async () => {
  const world = montraWorld({ wallet: wallet.address, claimable: 1000n * E });
  world.setBalance(A.montra, wallet.address, 0n);
  const strip = { eth_getTransactionReceipt: async (p, next) => { const r = await next(); return r && { ...r, logs: r.logs.filter((l) => l.address.toLowerCase() !== A.hook.toLowerCase()) }; } };
  const p = setupWith({ world, handlers: strip });
  const c = await p.cycle.run();
  assert.equal(c.status, 'running');
  assert.match(c.note, /could not be read from the hook's log \(0x[0-9a-f]{64}\); an operator must resolve cycle/);
  await repo.finishCycle(c.id, { status: 'failed', error: 'test cleanup' });
});

test('a dry-run cycle that fails after its claim finishes failed with its real error', async () => {
  const { cycle } = setup({ cfg: { dryRun: true, burnPct: 60, gasPct: 60 } });
  const c = await cycle.run();
  assert.equal(c.status, 'failed');
  assert.match(c.error, /split exceeds/);
});

test('a held dev transfer is settled after a restart without DEV_PAYOUT_ADDRESS, not skipped', async () => {
  let hold = true;
  const dead = A.dead.slice(2).toLowerCase();
  const { world, cycle } = setup({ cfg: { rewardPct: 60, devPct: 10, devPayoutAddress: A.dead }, world: { onSend: (rec) => (hold && isTransfer(rec) && rec.tx.data.includes(dead) ? { receipt: false } : null) } });
  const c1 = await cycle.run();
  assert.equal(c1.status, 'running');
  hold = false;
  world.land(world.sent.find((s) => isTransfer(s) && s.tx.data.includes(dead)).hash);
  const p = setupWith({ world, cfg: { rewardPct: 60, devPct: 10, devPayoutAddress: null } });
  const c2 = byId(await p.cycle.resumeUnfinished(), c1.id);
  assert.equal(c2.status, 'complete');
  assert.equal(step(c2, 'dev').status, 'ok');
  assert.equal(world.sent.filter((s) => isTransfer(s) && s.tx.data.includes(dead)).length, 1);
});

test('a retry whose send is held says so; the second call settles it without a new send or a balance check', async () => {
  let refuse = true; let hold = false;
  const { world, cycle } = setup({ world: { onSend: (rec) => {
    if (rec.tx.to !== A.router) return null;
    if (refuse) throw revertWith('TooLittleReceived', [1n, 2n]);
    return hold ? { receipt: false } : null;
  } } });
  const c = await cycle.run();
  assert.equal(step(c, 'buyback').status, 'failed');
  refuse = false; hold = true;
  await assert.rejects(cycle.retryLeg(c.id, 'burn'), /the retry's send may have gone out; run the same recovery again to settle it: /);
  hold = false;
  world.land(world.sent.find((s) => s.tx.to === A.router).hash);
  world.setBalance(A.montra, wallet.address, 0n); // the share is gone from the wallet: a balance check would refuse
  const r = await cycle.retryLeg(c.id, 'burn');
  assert.equal(r.status, 'ok');
  assert.equal(r.cycle.quote_burned, 200);
  assert.equal(world.sent.filter((s) => s.tx.to === A.router).length, 1);
});

test('a reverted reward transfer moved nothing: the leg is recorded failed and retryLeg pays holders once', async () => {
  const world = montraWorld({ wallet: wallet.address, claimable: 1000n * E });
  world.setBalance(A.montra, wallet.address, 0n);
  let revert = true;
  const p = setupWith({ world, handlers: revertWhen(world, (rec) => revert && isTransfer(rec)) });
  const c1 = await p.cycle.run();
  const c = c1.status === 'running' ? byId(await p.cycle.resumeUnfinished(), c1.id) : c1;
  assert.equal(step(c, 'reward').status, 'failed');
  assert.equal(c.status, 'failed');
  revert = false;
  world.setBalance(A.montra, wallet.address, 700n * E);
  const r = await p.cycle.retryLeg(c.id, 'reward');
  assert.equal(r.status, 'ok');
  assert.equal(r.cycle.status, 'complete');
  assert.equal((await repo.findSend({ cycleId: c.id, leg: 'reward', step: 'transfer#2' })).status, 'mined');
});

// ---- final fixes C1: a recovery can never take a held cycle's nonce; dropped bytes are rebuilt ----
const selfSend = (nonce) => wallet.signTransaction({ type: 2, chainId: 99901, nonce, to: wallet.address, data: '0x', value: 0n, gasLimit: 21000n, maxPriorityFeePerGas: 0n, maxFeePerGas: 10n ** 9n });
// An error whose message is exactly `message`.
const says = (message) => (err) => { assert.equal(err.message, message); return true; };

test('C1: a recovery is refused while another cycle\'s send is held; once that nonce is taken elsewhere the held swap is dropped, rebuilt, and the cycle completes', async () => {
  // The reviewer's superseded probe: cycle B's burn fails, cycle A's burn swap is held at nonce N.
  let mode = 'refuse';
  const { world, cycle, clock } = setup({ world: { onSend: (rec) => {
    if (rec.tx.to !== A.router) return null;
    if (mode === 'refuse') throw revertWith('TooLittleReceived', [1n, 2n]);
    if (mode === 'drop') throw new RpcError({ code: -32000, message: 'upstream hiccup' }); // not taken; unknown, so maybe sent
    return null;
  } } });
  const b = await cycle.run();
  assert.equal(step(b, 'buyback').status, 'failed');
  world.state.claimable = 1000n * E;
  mode = 'drop';
  const a = await cycle.run();
  assert.equal(a.status, 'running');
  const held = await repo.findSend({ cycleId: a.id, leg: 'buyback', step: 'swap' });
  assert.equal(held.status, 'signed');
  mode = 'ok';
  // (a) POST /recover on B is refused while A's send may still be on its way.
  await assert.rejects(cycle.retryLeg(b.id, 'burn'), says(`another send may still be on its way (cycle ${a.id} buyback/swap); wait for it to settle`));
  assert.equal(await repo.findSend({ cycleId: b.id, leg: 'buyback', step: 'swap#2' }), null);
  // Any other use of the key takes nonce N; A's held bytes can never land now.
  await world.rpc.call('eth_sendRawTransaction', [await selfSend(held.nonce)]);
  // wave 2 R1: the first resume only suspects the drop; a resume 60 s later confirms it.
  const suspected = byId(await cycle.resumeUnfinished(), a.id);
  assert.equal(suspected.status, 'running');
  assert.match(suspected.note, new RegExp(held.hash));
  assert.equal((await repo.findSend({ cycleId: a.id, leg: 'buyback', step: 'swap' })).drop_suspect.hash, held.hash);
  clock.advance(61_000);
  const out = byId(await cycle.resumeUnfinished(), a.id);
  assert.equal(out.status, 'complete');
  assert.equal(step(out, 'buyback').status, 'ok');
  const row = await repo.findSend({ cycleId: a.id, leg: 'buyback', step: 'swap' });
  assert.equal(row.status, 'mined');
  assert.notEqual(row.hash, held.hash);
  assert.ok(row.nonce > held.nonce, 'built fresh at a new nonce');
  assert.match(row.note, /dropped/);
  assert.ok(!world.sent.some((s) => s.hash === held.hash), 'the dead bytes never landed');
  assert.equal(world.sent.filter((s) => s.tx.to === A.router).length, 1);
  assert.equal((await repo.getUnsettledSends()).length, 0);
  // With A settled, B's recovery goes through.
  const r = await cycle.retryLeg(b.id, 'burn');
  assert.equal(r.status, 'ok');
});

test('C1: a recovery is refused while another cycle is unfinished, even with no send held', async () => {
  const { cycle } = setup({ world: { onSend: (rec) => { if (rec.tx.to === A.router) throw revertWith('TooLittleReceived', [1n, 2n]); } } });
  const c = await cycle.run();
  assert.equal(step(c, 'buyback').status, 'failed');
  const other = await repo.createCycle({ dryRun: false });
  try {
    await assert.rejects(cycle.retryLeg(c.id, 'burn'), says(`another cycle is unfinished (cycle ${other}); wait for it to settle`));
  } finally {
    await repo.finishCycle(other, { status: 'failed', error: 'test cleanup' });
  }
});

test('C1: a recovery is refused while another recovery\'s send is held; that recovery still settles itself', async () => {
  let refuse = true; let hold = false;
  const { world, cycle } = setup({ world: { onSend: (rec) => {
    if (rec.tx.to !== A.router && rec.tx.to !== A.universalRouter) return null;
    if (refuse) throw revertWith('TooLittleReceived', [1n, 2n]);
    return hold && rec.tx.to === A.router ? { receipt: false } : null;
  } } });
  const x = await cycle.run(); // burn and gas both refused
  assert.equal(step(x, 'buyback').status, 'failed');
  assert.equal(step(x, 'gas').status, 'failed');
  refuse = false; hold = true;
  await assert.rejects(cycle.retryLeg(x.id, 'burn'), /the retry's send may have gone out/);
  await assert.rejects(cycle.retryLeg(x.id, 'gas'), says(`another send may still be on its way (cycle ${x.id} buyback/swap#2); wait for it to settle`));
  hold = false;
  world.land(world.sent.find((s) => s.tx.to === A.router).hash);
  assert.equal((await cycle.retryLeg(x.id, 'burn')).status, 'ok'); // its own held rows do not refuse it
  assert.equal((await cycle.retryLeg(x.id, 'gas')).status, 'ok');
});

test('C1: a dropped claim moved nothing, so the cycle claims afresh', async () => {
  let drop = true;
  const { world, cycle, clock } = setup({ world: { onSend: (rec) => { if (drop && rec.tx.to === A.hook) throw new RpcError({ code: -32000, message: 'upstream hiccup' }); return null; } } });
  const c1 = await cycle.run();
  assert.equal(c1.status, 'running');
  const held = await repo.findSend({ cycleId: c1.id, leg: 'claim', step: 'claim' });
  drop = false;
  await world.rpc.call('eth_sendRawTransaction', [await selfSend(held.nonce)]);
  assert.equal(byId(await cycle.resumeUnfinished(), c1.id).status, 'running', 'suspected, not yet dropped');
  clock.advance(61_000);
  const c2 = byId(await cycle.resumeUnfinished(), c1.id);
  assert.equal(c2.status, 'complete');
  assert.equal(c2.quote_claimed, 1000);
  assert.equal(world.sent.filter((s) => s.tx.to === A.hook).length, 1);
});

test('C1: a dropped claim whose rebuild fails before sending moved nothing: the cycle fails, it is not held', async () => {
  let drop = true;
  const world = montraWorld({ wallet: wallet.address, claimable: 1000n * E, onSend: (rec) => { if (drop && rec.tx.to === A.hook) throw new RpcError({ code: -32000, message: 'upstream hiccup' }); return null; } });
  world.setBalance(A.montra, wallet.address, 0n);
  const clock = fakeClock(); // both processes read the same time
  const first = setupWith({ world, clock });
  const c1 = await first.cycle.run();
  assert.equal(c1.status, 'running');
  const held = await repo.findSend({ cycleId: c1.id, leg: 'claim', step: 'claim' });
  drop = false;
  await world.rpc.call('eth_sendRawTransaction', [await selfSend(held.nonce)]);
  const hook = A.hook.toLowerCase();
  const noEstimate = setupWith({ world, clock, handlers: { eth_estimateGas: (p, next) => { if (String(p[0].to).toLowerCase() === hook) throw new Error('estimate down'); return next(); } } });
  assert.equal(byId(await noEstimate.cycle.resumeUnfinished(), c1.id).status, 'running', 'suspected, not yet dropped');
  clock.advance(61_000);
  const c2 = byId(await noEstimate.cycle.resumeUnfinished(), c1.id);
  assert.equal(c2.status, 'failed');
  assert.match(c2.error, /could not estimate gas/);
  assert.equal((await repo.findSend({ cycleId: c1.id, leg: 'claim', step: 'claim' })).status, 'dropped');
  assert.equal(world.sent.filter((s) => s.tx.to === A.hook).length, 0);
});

// ---- final fixes I1: a cycle held for an operator does not grow an error step every tick ----
test('I1: a permanently held cycle resumed many times keeps one error step', async () => {
  const world = montraWorld({ wallet: wallet.address, claimable: 1000n * E });
  world.setBalance(A.montra, wallet.address, 0n);
  const strip = { eth_getTransactionReceipt: async (p, next) => { const r = await next(); return r && { ...r, logs: r.logs.filter((l) => l.address.toLowerCase() !== A.hook.toLowerCase()) }; } };
  const p = setupWith({ world, handlers: strip });
  const c = await p.cycle.run();
  assert.equal(c.status, 'running');
  for (let i = 0; i < 4; i += 1) assert.equal(byId(await p.cycle.resumeUnfinished(), c.id).status, 'running');
  const after = await repo.getCycleWithSteps(c.id);
  assert.equal(after.steps.filter((s) => s.name === 'error').length, 1);
  assert.match(after.note, /an operator must resolve cycle/);
  await repo.finishCycle(c.id, { status: 'failed', error: 'test cleanup' });
});

test('I1: a held send that stays held does not grow an error step per resume; each distinct error is kept once', async () => {
  let hold = true;
  const { world, cycle } = setup({ world: { onSend: (rec) => (hold && rec.tx.to === A.router ? { receipt: false } : null) } });
  const c = await cycle.run();
  assert.equal(c.status, 'running');
  for (let i = 0; i < 3; i += 1) await cycle.resumeUnfinished();
  const errors = (await repo.getCycleWithSteps(c.id)).steps.filter((s) => s.name === 'error');
  assert.equal(new Set(errors.map((e) => e.detail.message)).size, errors.length, 'no error step repeats the one before it');
  assert.ok(errors.length <= 2, `held swap grew ${errors.length} error steps`);
  hold = false;
  world.land(world.sent.find((s) => s.tx.to === A.router).hash);
  assert.equal(byId(await cycle.resumeUnfinished(), c.id).status, 'complete');
});

// ---- final fixes minor 3: a swap with no price is a failed leg that sent nothing ----
test('minor 3: a burn quoted at 0 fails its leg before any send; the other legs still run', async () => {
  const { world, cycle } = setup({ world: { buyOut: () => 0n } });
  const c = await cycle.run();
  assert.equal(c.status, 'complete');
  assert.equal(step(c, 'buyback').status, 'failed');
  assert.equal(step(c, 'buyback').detail.error, 'the quote for this swap is 0; not trading without a price');
  assert.equal(step(c, 'gas').status, 'ok');
  assert.equal(world.attempts.filter((s) => s.tx.to === A.router).length, 0);
  assert.ok(!world.attempts.some((s) => s.tx.to === A.montra && s.tx.data.includes(A.router.slice(2).toLowerCase())), 'no approval for the router either');
});

// ---- final fixes wave 2 R1 (N3): a dropped swap rebuilt under a zero quote never trades ----
for (const [label, to, leg, zero] of [
  ['burn', A.router, 'buyback', (world) => { world.state.buyOut = () => 0n; }],
  ['gas', A.universalRouter, 'gas', (world) => { world.state.routeOut = () => 0n; }],
]) {
  test(`R1 (N3): a dropped ${label} swap rebuilt while its pool quotes 0 fails its leg and sends no trade`, async () => {
    let drop = true;
    const { world, cycle, clock } = setup({ world: { onSend: (rec) => {
      if (drop && rec.tx.to === to) throw new RpcError({ code: -32000, message: 'upstream hiccup' }); // not taken; maybe sent
      return null;
    } } });
    const c1 = await cycle.run();
    assert.equal(c1.status, 'running');
    const held = await repo.findSend({ cycleId: c1.id, leg, step: 'swap' });
    assert.equal(held.status, 'signed');
    drop = false;
    await world.rpc.call('eth_sendRawTransaction', [await selfSend(held.nonce)]); // its nonce is used elsewhere
    assert.equal(byId(await cycle.resumeUnfinished(), c1.id).status, 'running', 'suspected');
    zero(world);
    clock.advance(61_000);
    const c2 = byId(await cycle.resumeUnfinished(), c1.id);
    assert.equal(c2.status, 'complete');
    assert.equal(step(c2, leg).status, 'failed');
    assert.equal(step(c2, leg).detail.error, 'the quote for this swap is 0; not trading without a price');
    assert.equal((await repo.findSend({ cycleId: c1.id, leg, step: 'swap' })).status, 'dropped');
    assert.equal(world.sent.filter((s) => s.tx.to === to).length, 0, 'no trade, with minOut 0 or otherwise');
  });
}

// ---- final fixes wave 2 R2: a held approval is settled first, never abandoned as an orphan ----
const { holdReason, createRewardScheduler } = require('./scheduler');
const isApproveFor = (spender) => (rec) => rec.tx.to === A.montra && rec.tx.data.startsWith('0x095ea7b3') && rec.tx.data.toLowerCase().includes(spender.slice(2).toLowerCase());
const noOrphans = async () => { assert.equal(await holdReason(repo), null, 'the bot is not held'); assert.deepEqual(await repo.getOrphanedSends(), []); };

for (const variant of ['zero quote', 'quote read fails']) {
  test(`R2 (probe N1, ${variant}): a held burn approval is settled before the quote; no orphan, nothing held, recovery works`, async () => {
    let hold = true; let quoteFails = false;
    const world = montraWorld({ wallet: wallet.address, claimable: 1000n * E, onSend: (rec) => (hold && isApproveFor(A.router)(rec) ? { receipt: false } : null) });
    world.setBalance(A.montra, wallet.address, 0n);
    const router = A.router.toLowerCase();
    const p = setupWith({ world, handlers: { eth_call: async (q, next) => {
      if (quoteFails && String(q[0].to).toLowerCase() === router) throw new RpcError({ code: -32005, message: 'this RPC is busy; try again in a second', data: { montra: 'nodes' } });
      return next();
    } } });
    const c = await p.cycle.run();
    assert.equal(c.status, 'running', 'held at buyback/approve');
    const approve = await repo.findSend({ cycleId: c.id, leg: 'buyback', step: 'approve' });
    assert.equal(approve.status, 'sent');
    hold = false;
    world.land(approve.hash);
    if (variant === 'zero quote') world.state.buyOut = () => 0n; else quoteFails = true;
    const resumed = byId(await p.cycle.resumeUnfinished(), c.id);
    quoteFails = false;
    assert.equal(resumed.status, 'complete');
    assert.equal(step(resumed, 'buyback').status, 'failed');
    assert.equal((await repo.findSend({ cycleId: c.id, leg: 'buyback', step: 'approve' })).status, 'mined', 'the approval was settled, not abandoned');
    await noOrphans();
    world.state.buyOut = (x) => x * 3n;
    const r = await p.cycle.retryLeg(c.id, 'burn');
    assert.equal(r.status, 'ok');
    assert.equal(world.sent.filter(isApproveFor(A.router)).length, 1, 'approved once');
  });
}

test('R2 (probe N1-gas): a held Permit2 approval is settled before the zero quote; no orphan, nothing held', async () => {
  let hold = true;
  const { world, cycle } = setup({ world: { onSend: (rec) => (hold && isApproveFor(A.permit2)(rec) ? { receipt: false } : null) } });
  const c = await cycle.run();
  assert.equal(c.status, 'running');
  const ap = await repo.findSend({ cycleId: c.id, leg: 'gas', step: 'approve-permit2' });
  assert.equal(ap.status, 'sent');
  hold = false;
  world.state.routeOut = () => 0n;
  // Not landed yet: the identical bytes are re-sent and the cycle stays held, the approval never abandoned.
  const still = byId(await cycle.resumeUnfinished(), c.id);
  assert.equal(still.status, 'running');
  assert.ok(!still.steps.some((s) => s.name === 'gas'), 'no gas step while its approval is on its way');
  world.land(ap.hash);
  const done = byId(await cycle.resumeUnfinished(), c.id);
  assert.equal(done.status, 'complete');
  assert.equal(step(done, 'gas').status, 'failed');
  assert.equal(step(done, 'gas').detail.error, 'the quote for this swap is 0; not trading without a price');
  assert.equal((await repo.findSend({ cycleId: c.id, leg: 'gas', step: 'approve-permit2' })).status, 'mined');
  await noOrphans();
});

test('R2: a held gas approval is settled and its swap done even when the ceiling is reached meanwhile', async () => {
  let hold = true;
  const { world, cycle } = setup({ cfg: { gasCeilingHype: 5 }, world: { onSend: (rec) => (hold && isApproveFor(A.permit2)(rec) ? { receipt: false } : null) } });
  const c = await cycle.run();
  assert.equal(c.status, 'running');
  hold = false;
  world.land((await repo.findSend({ cycleId: c.id, leg: 'gas', step: 'approve-permit2' })).hash);
  world.state.hype = 10n * E; // over the ceiling now
  const done = byId(await cycle.resumeUnfinished(), c.id);
  assert.equal(done.status, 'complete');
  assert.equal(step(done, 'gas').status, 'ok', 'any live gas row means the leg is being settled, not skipped');
  assert.equal(world.sent.filter((s) => s.tx.to === A.universalRouter).length, 1);
  await noOrphans();
});

test('R2: failed() backstop: a leg error while any of its sends is still held keeps the cycle held, never fails the leg', async () => {
  let hold = true;
  const { world, cycle, chain } = setup({ world: { onSend: (rec) => (hold && isApproveFor(A.router)(rec) ? { receipt: false } : null) } });
  const c = await cycle.run();
  assert.equal(c.status, 'running');
  const real = chain.addresses;
  chain.addresses = async () => { throw new Error('registry read failed'); }; // fails before the approval can be settled
  const held = byId(await cycle.resumeUnfinished(), c.id);
  assert.equal(held.status, 'running', 'held, not failed');
  assert.ok(!held.steps.some((s) => s.name === 'buyback'), 'no failed buyback step');
  assert.match(held.note, /waiting on a send that may have gone out/);
  chain.addresses = real;
  hold = false;
  world.land((await repo.findSend({ cycleId: c.id, leg: 'buyback', step: 'approve' })).hash);
  const done = byId(await cycle.resumeUnfinished(), c.id);
  assert.equal(done.status, 'complete');
  assert.equal(step(done, 'buyback').status, 'ok');
  await noOrphans();
});

test('R2: an orphaned retry send that lands is settled on a tick; the same recovery then records the leg ok without a new send', async () => {
  let refuse = true; let hold = false;
  const { world, cycle, chain, config } = setup({ world: { onSend: (rec) => {
    if (rec.tx.to !== A.router) return null;
    if (refuse) throw revertWith('TooLittleReceived', [1n, 2n]);
    return hold ? { receipt: false } : null;
  } } });
  const x = await cycle.run();
  assert.equal(step(x, 'buyback').status, 'failed');
  refuse = false; hold = true;
  await assert.rejects(cycle.retryLeg(x.id, 'burn'), /the retry's send may have gone out/);
  const orphan = await repo.findSend({ cycleId: x.id, leg: 'buyback', step: 'swap#2' });
  assert.equal(orphan.status, 'sent');
  assert.match(await holdReason(repo), /a recovery's send may have gone out/);
  hold = false;
  world.land(orphan.hash);
  const stepsBefore = (await repo.getCycleWithSteps(x.id)).steps.length;
  const scheduler = createRewardScheduler({ config, repo, cycle, chain, getPriceUsd: async () => 1, log: () => {}, warn: () => {} });
  await scheduler.pollOnce('gauge', { mayFire: false });
  assert.equal((await repo.findSend({ cycleId: x.id, leg: 'buyback', step: 'swap#2' })).status, 'mined', 'settled on the tick');
  assert.equal((await repo.getCycleWithSteps(x.id)).steps.length, stepsBefore, 'the tick records nothing else');
  await noOrphans();
  const r = await cycle.retryLeg(x.id, 'burn');
  assert.equal(r.status, 'ok');
  assert.equal(r.cycle.quote_burned, 200);
  assert.equal(world.sent.filter((s) => s.tx.to === A.router).length, 1, 'no new send');
});
