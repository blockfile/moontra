'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { startMongo } = require('../../test/helpers/mongo');

let mongo;
let db;
let repo;

test.before(async () => {
  mongo = await startMongo('moontra_repo_test');
  try {
    for (const m of ['../config', './index', './repository']) {
      delete require.cache[require.resolve(m)];
    }
    db = require('./index');
    repo = require('./repository');
    await db.connect();
  } catch (err) {
    // A failing setup must not leave mongod running and hang the suite.
    if (db) await db.close().catch(() => {});
    await mongo.stop();
    throw err;
  }
});

test.after(async () => {
  if (db) await db.close();
  if (mongo) await mongo.stop().catch(() => {});
});

const REAL_TX = `0x${'a'.repeat(64)}`;
const T = '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327';

test('a page of distributions comes back newest-first with a cursor', async () => {
  const cycleId = await repo.createCycle({ dryRun: false });
  for (let i = 0; i < 3; i += 1) {
    await repo.addDistribution({
      cycleId,
      token: '0xAA',
      rewardToken: '0xnvda',
      amountRaw: '1000',
      amountUi: 1.5,
      transferSignature: `0x${String(i + 5).repeat(64)}`,
      signature: `0x${String(i).repeat(64)}`,
    });
  }

  const page = await repo.getDistributionPage(2, null);
  assert.strictEqual(page.rows.length, 2);
  assert.ok(page.rows[0].id > page.rows[1].id, 'newest first');
  assert.strictEqual(page.nextCursor, String(page.rows[1].id));

  const next = await repo.getDistributionPage(2, page.nextCursor);
  assert.ok(next.rows.length >= 1);
  assert.ok(next.rows.every((r) => r.id < Number(page.nextCursor)));
});

test('the distributed total counts only distributions with a real tx hash', async () => {
  const cycleId = await repo.createCycle({ dryRun: true });
  await repo.addDistribution({
    cycleId, token: '0xAA', rewardToken: '0xsim', amountRaw: '1', amountUi: 99,
    transferSignature: 'dry_0x1', signature: 'dry_0x2',
  });
  const totals = await repo.getDistributedTotal('0xsim');
  assert.strictEqual(totals.totalUi, 0, 'a simulated distribution must never be counted');
});

test('a simulated distribution never reaches the public feed either', async () => {
  const page = await repo.getDistributionPage(50, null);
  assert.ok(
    page.rows.every((r) => new RegExp(repo.REAL_TX_HASH).test(r.signature)),
    'every served row must carry a real transaction hash'
  );
});

test('a failed distribution is excluded even when its hash looks real', async () => {
  const cycleId = await repo.createCycle({ dryRun: false });
  await repo.addDistribution({
    cycleId, token: '0xAA', rewardToken: '0xnvda', amountRaw: '5', amountUi: 5,
    transferSignature: REAL_TX, signature: `0x${'b'.repeat(64)}`, status: 'failed',
  });
  const page = await repo.getDistributionPage(50, null);
  assert.ok(!page.rows.some((r) => r.cycle_id === cycleId), 'a failed distribution is not a payout');
});

test('addDistribution is idempotent per cycle and transfer', async () => {
  const cycleId = await repo.createCycle({ dryRun: false });
  const args = {
    cycleId, token: '0xAA', rewardToken: T, amountRaw: '2', amountUi: 2,
    transferSignature: '0x' + 'c'.repeat(64), signature: '0x' + 'd'.repeat(64),
  };
  const first = await repo.addDistribution(args);
  const second = await repo.addDistribution(args);
  assert.strictEqual(second, first);
  // a re-recorded transfer under another signature (a resumed parked reward) is the same money
  assert.strictEqual(await repo.addDistribution({ ...args, signature: '0x' + 'e'.repeat(64) }), first);
  const page = await repo.getDistributionPage(500);
  assert.strictEqual(page.rows.filter((r) => r.cycle_id === cycleId).length, 1);
});

test('a send is upserted by cycle, leg and step, and a later write without raw keeps the bytes', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.recordSend({ cycleId: id, leg: 'claim', step: 'claim', status: 'signed', raw: '0xabc', hash: '0x' + '1'.repeat(64), nonce: 7, dryRun: false, from: '0xF' });
  await repo.recordSend({ cycleId: id, leg: 'claim', step: 'claim', status: 'mined', hash: '0x' + '1'.repeat(64), nonce: 7, dryRun: false, from: '0xF' });
  const s = await repo.findSend({ cycleId: id, leg: 'claim', step: 'claim' });
  assert.equal(s.status, 'mined');
  assert.equal(s.raw, '0xabc');
  assert.equal(s.from, '0xf', 'addresses are stored lowercased');
  assert.equal((await repo.getUnsettledSends()).some((x) => x.cycle_id === id), false);
});

test('unsettled sends are live signed/sent sends with bytes; dry-run sends never are', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.recordSend({ cycleId: id, leg: 'reward', step: 'transfer', status: 'sent', raw: '0xdef', hash: '0x' + '2'.repeat(64), nonce: 8, dryRun: false });
  await repo.recordSend({ cycleId: id, leg: 'reward', step: 'distribute', status: 'signed', hash: '0x' + '3'.repeat(64), nonce: 9, dryRun: true });
  const u = (await repo.getUnsettledSends()).filter((s) => s.cycle_id === id);
  assert.deepEqual(u.map((s) => s.step), ['transfer']);
});

test('a refused send stores its error and is never unsettled', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.recordSend({ cycleId: id, leg: 'dev', step: 'transfer', status: 'refused', error: 'nope', hash: null, nonce: 1, dryRun: false });
  const s = await repo.findSend({ cycleId: id, leg: 'dev', step: 'transfer' });
  assert.equal(s.status, 'refused');
  assert.equal(s.error, 'nope');
  assert.equal((await repo.getUnsettledSends()).some((x) => x.cycle_id === id), false);
});

test('updateCycle sets whitelisted fields without finishing; unfinished cycles are listed', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.updateCycle(id, { claimed_raw: '5000', split_raw: { reward: '3500' }, bogus: 1 });
  const c = await repo.getCycleWithSteps(id);
  assert.equal(c.claimed_raw, '5000');
  assert.equal(c.finished_at, null);
  assert.equal('bogus' in c, false);
  assert.ok((await repo.getUnfinishedCycles()).some((x) => x.id === id));
  await repo.finishCycle(id, { status: 'complete' });
  assert.ok(!(await repo.getUnfinishedCycles()).some((x) => x.id === id));
});

test('distributions: only ok rows with a real hash are paged and totalled; dry_ hashes never', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.addDistribution({ cycleId: id, token: '0xAA', rewardToken: T, amountRaw: '7000000000000000000', amountUi: 7, transferSignature: '0x' + 'a'.repeat(64), signature: '0x' + 'b'.repeat(64) });
  await repo.addDistribution({ cycleId: id, token: '0xAA', rewardToken: T, amountRaw: '1', amountUi: 1, transferSignature: 'dry_0x1', signature: 'dry_0x2' });
  const page = await repo.getDistributionPage(50);
  assert.equal(page.rows.filter((r) => r.cycle_id === id).length, 1);
  assert.equal(page.rows.find((r) => r.cycle_id === id).amount_ui, 7);
  const total = await repo.getDistributedTotal(T);
  assert.equal(total.holders, null);
  assert.ok(total.totalUi >= 7);
});

test('failed legs lists failed reward, buyback, gas and dev steps only', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.addStep({ cycleId: id, name: 'buyback', status: 'failed', detail: { error: 'slippage' } });
  await repo.addStep({ cycleId: id, name: 'claim', status: 'ok' });
  const f = await repo.getFailedLegs();
  assert.ok(f.some((s) => s.cycle_id === id && s.name === 'buyback'));
  assert.ok(!f.some((s) => s.cycle_id === id && s.name === 'claim'));
});

test('burn page and total read only real, burned buyback steps', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.addStep({ cycleId: id, name: 'buyback', status: 'ok', signature: '0x' + 'e'.repeat(64), detail: { burned: true, tokensBought: 4, quoteSpent: 2 } });
  await repo.addStep({ cycleId: id, name: 'buyback', status: 'ok', signature: 'dry_0x9', detail: { burned: true, tokensBought: 100, quoteSpent: 100 } });
  const page = await repo.getBurnPage(50);
  assert.equal(page.rows.filter((r) => r.cycle_id === id).length, 1);
  assert.ok((await repo.getBurnTotal()).tokensBurned >= 4);
});

test('distribution state is stored once and read back; stats sum claim steps', async () => {
  await repo.setDistributionState({ a: 1 });
  await repo.setDistributionState({ b: 2 });
  const s = await repo.getDistributionState();
  assert.equal(s.a, 1);
  assert.equal(s.b, 2);
  const id = await repo.createCycle({ dryRun: false });
  await repo.addStep({ cycleId: id, name: 'claim', status: 'ok', detail: { quoteClaimed: 3 } });
  await repo.finishCycle(id, { status: 'complete', quote_distributed: 2 });
  const st = await repo.getStats();
  assert.ok(st.total_quote_claimed >= 3);
  assert.ok(st.total_quote_distributed >= 2);
  assert.equal((await repo.getLastCycle()).id >= id, true);
  assert.ok((await repo.getCycles(5, 0)).items.length > 0);
});

test('a dropped send keeps its note and is never unsettled', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.recordSend({ cycleId: id, leg: 'buyback', step: 'swap', status: 'signed', raw: '0x0a', hash: '0x' + '4'.repeat(64), nonce: 3, dryRun: false });
  assert.ok((await repo.getUnsettledSends()).some((x) => x.cycle_id === id));
  await repo.recordSend({ cycleId: id, leg: 'buyback', step: 'swap', status: 'dropped', hash: '0x' + '4'.repeat(64), nonce: 3, dryRun: false, note: 'dropped: nonce 3 was taken' });
  const s = await repo.findSend({ cycleId: id, leg: 'buyback', step: 'swap' });
  assert.equal(s.status, 'dropped');
  assert.equal(s.note, 'dropped: nonce 3 was taken');
  assert.equal(s.raw, '0x0a');
  assert.equal((await repo.getUnsettledSends()).some((x) => x.cycle_id === id), false);
  await repo.finishCycle(id, { status: 'failed' });
});

test('orphaned sends are unsettled sends whose cycle is no longer running (a recovery\'s held send)', async () => {
  const running = await repo.createCycle({ dryRun: false });
  const finished = await repo.createCycle({ dryRun: false });
  await repo.finishCycle(finished, { status: 'complete' });
  await repo.recordSend({ cycleId: running, leg: 'gas', step: 'swap', status: 'sent', raw: '0x0b', hash: '0x' + '5'.repeat(64), nonce: 4, dryRun: false });
  await repo.recordSend({ cycleId: finished, leg: 'buyback', step: 'swap#2', status: 'sent', raw: '0x0c', hash: '0x' + '6'.repeat(64), nonce: 5, dryRun: false });
  const o = await repo.getOrphanedSends();
  assert.ok(o.some((s) => s.cycle_id === finished && s.step === 'swap#2'));
  assert.ok(!o.some((s) => s.cycle_id === running));
  for (const [cycleId, leg, step] of [[running, 'gas', 'swap'], [finished, 'buyback', 'swap#2']]) {
    await repo.recordSend({ cycleId, leg, step, status: 'mined', dryRun: false });
  }
  await repo.finishCycle(running, { status: 'complete' });
});

// final fixes I2: one live bot per database and wallet

test('the bot lock: acquire when absent, renew while ours, refuse while another owner holds it', async () => {
  const t0 = new Date('2026-11-29T10:00:00.000Z');
  assert.strictEqual(await repo.acquireBotLock('aaa', 180000, { now: t0, host: 'h1', pid: 11 }), true);
  let l = await repo.getBotLock();
  assert.strictEqual(l.owner, 'aaa');
  assert.strictEqual(l.host, 'h1');
  assert.strictEqual(l.pid, 11);
  assert.strictEqual(new Date(l.expiresAt).toISOString(), '2026-11-29T10:03:00.000Z');
  const t1 = new Date('2026-11-29T10:01:00.000Z');
  assert.strictEqual(await repo.acquireBotLock('aaa', 180000, { now: t1, host: 'h1', pid: 11 }), true, 'renewed');
  l = await repo.getBotLock();
  assert.strictEqual(new Date(l.expiresAt).toISOString(), '2026-11-29T10:04:00.000Z');
  assert.strictEqual(await repo.acquireBotLock('bbb', 180000, { now: t1, host: 'h2', pid: 22 }), false, 'held by aaa');
  assert.strictEqual((await repo.getBotLock()).owner, 'aaa');
  await repo.releaseBotLock('bbb'); // not bbb's to release
  assert.strictEqual((await repo.getBotLock()).owner, 'aaa');
  await repo.releaseBotLock('aaa');
  assert.strictEqual(await repo.getBotLock(), null);
});

test('the bot lock: an expired lock is taken by another owner, and the old owner cannot renew it', async () => {
  const t0 = new Date('2026-11-29T11:00:00.000Z');
  assert.strictEqual(await repo.acquireBotLock('old', 180000, { now: t0, host: 'h1', pid: 1 }), true);
  const late = new Date('2026-11-29T11:03:00.001Z'); // one ms past the TTL
  assert.strictEqual(await repo.acquireBotLock('new', 180000, { now: late, host: 'h2', pid: 2 }), true, 'stolen after expiry');
  const l = await repo.getBotLock();
  assert.strictEqual(l.owner, 'new');
  assert.strictEqual(l.host, 'h2');
  assert.strictEqual(await repo.acquireBotLock('old', 180000, { now: late, host: 'h1', pid: 1 }), false, 'the old owner lost it');
  await repo.releaseBotLock('new');
});

test('the bot lock defaults to this host and pid and the current time', async () => {
  assert.strictEqual(await repo.acquireBotLock('ccc', 60000), true);
  const l = await repo.getBotLock();
  assert.strictEqual(l.host, require('os').hostname());
  assert.strictEqual(l.pid, process.pid);
  assert.ok(new Date(l.expiresAt).getTime() > Date.now());
  await repo.releaseBotLock('ccc');
});

// final fixes minor 1: GET /status lists a leg only while its latest attempt failed

test('failed legs lists a leg only while the latest step of that name in that cycle failed', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.addStep({ cycleId: id, name: 'buyback', status: 'failed', detail: { error: 'slippage' } });
  await repo.addStep({ cycleId: id, name: 'gas', status: 'failed', detail: { error: 'no route' } });
  let f = (await repo.getFailedLegs()).filter((s) => s.cycle_id === id);
  assert.deepStrictEqual(f.map((s) => s.name).sort(), ['buyback', 'gas']);
  await repo.addStep({ cycleId: id, name: 'buyback', status: 'ok', detail: {} }); // recovered
  f = (await repo.getFailedLegs()).filter((s) => s.cycle_id === id);
  assert.deepStrictEqual(f.map((s) => s.name), ['gas']);
  assert.strictEqual(f[0].detail.error, 'no route');
  await repo.addStep({ cycleId: id, name: 'gas', status: 'failed', detail: { error: 'still no route' } }); // a retry failed too
  f = (await repo.getFailedLegs()).filter((s) => s.cycle_id === id);
  assert.strictEqual(f.length, 1, 'one row per leg, its latest attempt');
  assert.strictEqual(f[0].detail.error, 'still no route');
  await repo.finishCycle(id, { status: 'complete' });
});

// final fixes wave 2 R1: the first phase of a drop is a mark on the row, not a status

test('markDropSuspect marks and clears a suspicion without touching the status; a suspect send is still unsettled', async () => {
  const id = await repo.createCycle({ dryRun: false });
  const key = { cycleId: id, leg: 'reward', step: 'transfer' };
  await repo.recordSend({ ...key, status: 'sent', raw: '0x0d', hash: '0x' + '8'.repeat(64), nonce: 6, dryRun: false });
  await repo.markDropSuspect(key, { at: '2026-11-29T12:00:00.000Z', count: 7, hash: '0x' + '8'.repeat(64) });
  let s = await repo.findSend(key);
  assert.strictEqual(s.status, 'sent');
  assert.deepStrictEqual(s.drop_suspect, { at: '2026-11-29T12:00:00.000Z', count: 7, hash: '0x' + '8'.repeat(64) });
  assert.ok((await repo.getUnsettledSends()).some((x) => x.cycle_id === id), 'still held until a drop is confirmed');
  await repo.markDropSuspect(key, null);
  s = await repo.findSend(key);
  assert.strictEqual(s.drop_suspect, undefined);
  assert.strictEqual(s.status, 'sent');
  assert.deepStrictEqual((await repo.getSends({ cycleId: id, leg: 'reward' })).map((r) => r.step), ['transfer']);
  await repo.recordSend({ ...key, status: 'mined', dryRun: false });
  await repo.finishCycle(id, { status: 'complete' });
});
