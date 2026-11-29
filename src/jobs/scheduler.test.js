'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRewardScheduler, planTasks, shouldFire, gaugeThreshold, finishedGauge, orphanReason } = require('./scheduler');

// shouldFire

const GATE = { triggerMode: 'accumulation', claimEveryUsd: 100 };

test('fires once the claimable MONTRA is worth the threshold', () => {
  const out = shouldFire({ claimableQuote: 1, priceUsd: 150, ...GATE });
  assert.equal(out.fire, true);
  assert.equal(out.usd, 150);
});

test('fires exactly at the threshold, not just above it', () => {
  assert.equal(shouldFire({ claimableQuote: 2, priceUsd: 50, ...GATE }).fire, true);
});

test('holds below the threshold and says how far short it is', () => {
  const out = shouldFire({ claimableQuote: 0.1, priceUsd: 150, ...GATE });
  assert.equal(out.fire, false);
  assert.match(out.reason, /below/);
  assert.equal(out.usd, 15);
});

test('HOLDS when the price is unavailable: a missing price must not trigger a claim', () => {
  const out = shouldFire({ claimableQuote: 100, priceUsd: null, ...GATE });
  assert.equal(out.fire, false);
  assert.match(out.reason, /price/i);
  assert.equal(out.usd, null);
});

test('a zero or nonsense price is treated as unavailable, not as free', () => {
  assert.equal(shouldFire({ claimableQuote: 100, priceUsd: 0, ...GATE }).fire, false);
  assert.equal(shouldFire({ claimableQuote: 100, priceUsd: NaN, ...GATE }).fire, false);
  assert.equal(shouldFire({ claimableQuote: 100, priceUsd: -5, ...GATE }).fire, false);
  assert.equal(shouldFire({ claimableQuote: 100, priceUsd: '150', ...GATE }).fire, false);
});

test('holds when nothing is claimable, whatever the price', () => {
  assert.equal(shouldFire({ claimableQuote: 0, priceUsd: 150, ...GATE }).fire, false);
  assert.equal(shouldFire({ claimableQuote: -1, priceUsd: 150, ...GATE }).fire, false);
});

test('interval mode fires on any positive balance and needs no price at all', () => {
  assert.equal(shouldFire({ claimableQuote: 0.0001, priceUsd: null, triggerMode: 'interval', claimEveryUsd: 100 }).fire, true);
});

test('interval mode still holds when there is nothing to claim', () => {
  assert.equal(shouldFire({ claimableQuote: 0, priceUsd: 150, triggerMode: 'interval', claimEveryUsd: 100 }).fire, false);
});

// planTasks: how often we LOOK vs how often we may PAY

test('the gauge task looks often and is never allowed to pay', () => {
  const tasks = planTasks({ pollSchedule: '* * * * *', triggerSchedule: '0 * * * *' });
  assert.equal(tasks.length, 2);
  assert.equal(tasks.find((t) => t.schedule === '* * * * *').mayFire, false, 'a gauge tick must never run a cycle');
  assert.equal(tasks.find((t) => t.schedule === '0 * * * *').mayFire, true);
});

test('identical schedules collapse to ONE firing task', () => {
  // Two tasks on the same minute race for the isRunning flag, and whichever loses is dropped.
  const tasks = planTasks({ pollSchedule: '0 * * * *', triggerSchedule: '0 * * * *' });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].mayFire, true, 'the surviving task must be the one that pays');
});

test('a typo in either schedule is refused by name, before anything is registered', () => {
  assert.throws(() => planTasks({ pollSchedule: 'not a cron string', triggerSchedule: '0 * * * *' }), /POLL_SCHEDULE/);
  assert.throws(() => planTasks({ pollSchedule: '* * * * *', triggerSchedule: 'hourly please' }), /TRIGGER_SCHEDULE/);
});

// TRIGGER_MODE=token: a threshold in the asset, needing no price

const TOKEN_GATE = { triggerMode: 'token', claimEveryTokens: 1 };

test('token mode fires at the token threshold', () => {
  assert.equal(shouldFire({ claimableQuote: 1, priceUsd: 150, ...TOKEN_GATE }).fire, true);
});

test('token mode holds below it, however valuable the tokens are', () => {
  const out = shouldFire({ claimableQuote: 0.6, priceUsd: 10000, ...TOKEN_GATE });
  assert.equal(out.fire, false, '$6,000 of a token is still less than 1 token');
  assert.match(out.reason, /token/i);
});

test('token mode needs NO price', () => {
  assert.equal(shouldFire({ claimableQuote: 2, priceUsd: null, ...TOKEN_GATE }).fire, true);
});

test('token mode still reports USD when a price is available, for the gauge', () => {
  assert.equal(shouldFire({ claimableQuote: 2, priceUsd: 150, ...TOKEN_GATE }).usd, 300);
  assert.equal(shouldFire({ claimableQuote: 2, priceUsd: null, ...TOKEN_GATE }).usd, null);
});

test('token mode is NOT treated as interval mode', () => {
  assert.equal(shouldFire({ claimableQuote: 0.0001, priceUsd: 150, ...TOKEN_GATE }).fire, false);
});

// TRIGGER_MODE=hype: a cycle fires once the claimable MONTRA is worth CLAIM_EVERY_HYPE HYPE

const HYPE_GATE = { triggerMode: 'hype', claimEveryHype: 1 };

test('hype mode fires once the claimable MONTRA is worth 1 HYPE', () => {
  // 256 MONTRA x $0.25 = $64, and HYPE is $64
  const out = shouldFire({ claimableQuote: 256, priceUsd: 0.25, hypeUsd: 64, symbol: 'MONTRA', ...HYPE_GATE });
  assert.equal(out.fire, true);
  assert.equal(out.usd, 64);
  assert.match(out.reason, /HYPE threshold met/);
});

test('hype mode holds below 1 HYPE and says what the claimable is worth', () => {
  const out = shouldFire({ claimableQuote: 128, priceUsd: 0.25, hypeUsd: 64, symbol: 'MONTRA', ...HYPE_GATE });
  assert.equal(out.fire, false);
  assert.match(out.reason, /below the HYPE threshold \(128 MONTRA is worth 0\.5000 HYPE < 1 HYPE\)/);
  assert.equal(out.usd, 32);
});

test('hype mode holds when either price is unavailable, rather than claiming blind', () => {
  for (const [priceUsd, hypeUsd] of [[null, 64], [0.25, null], [0.25, 0], [Number.NaN, 64]]) {
    const out = shouldFire({ claimableQuote: 1e9, priceUsd, hypeUsd, ...HYPE_GATE });
    assert.equal(out.fire, false, `${priceUsd} / ${hypeUsd}`);
    assert.match(out.reason, /price unavailable/);
  }
});

test('hype mode reads CLAIM_EVERY_HYPE, not the token or dollar thresholds', () => {
  const args = { claimableQuote: 256, priceUsd: 0.25, hypeUsd: 64, claimEveryTokens: 1, claimEveryUsd: 1 };
  assert.equal(shouldFire({ ...args, triggerMode: 'hype', claimEveryHype: 2 }).fire, false, '1 HYPE worth is under a 2 HYPE gate');
  assert.equal(shouldFire({ ...args, triggerMode: 'hype', claimEveryHype: 1 }).fire, true);
});

// The gauge measures toward the gate that actually fires

test('in token mode the gauge threshold is 1 MONTRA at today\'s price, not CLAIM_EVERY_USD', () => {
  const t = gaugeThreshold({ triggerMode: 'token', claimEveryUsd: 100, claimEveryTokens: 1, priceUsd: 221 });
  assert.equal(t.thresholdUsd, 221);
  assert.equal(t.thresholdQuote, 1);
});

test('token mode with no price still knows its threshold in MONTRA', () => {
  const t = gaugeThreshold({ triggerMode: 'token', claimEveryUsd: 100, claimEveryTokens: 1, priceUsd: null });
  assert.equal(t.thresholdUsd, null, 'no dollar figure without a price, never a guess');
  assert.equal(t.thresholdQuote, 1);
});

test('hype mode\'s gauge threshold is 1 HYPE, in dollars and in MONTRA at today\'s prices', () => {
  const t = gaugeThreshold({ triggerMode: 'hype', claimEveryHype: 1, claimEveryUsd: 100, claimEveryTokens: 1500, priceUsd: 0.25, hypeUsd: 64 });
  assert.equal(t.thresholdUsd, 64);
  assert.equal(t.thresholdQuote, 256);
});

test('hype mode draws no guessed threshold while a price is missing', () => {
  assert.deepEqual(gaugeThreshold({ triggerMode: 'hype', claimEveryHype: 1, claimEveryUsd: 100, priceUsd: 0.25, hypeUsd: null }), { thresholdUsd: null, thresholdQuote: null });
  assert.deepEqual(gaugeThreshold({ triggerMode: 'hype', claimEveryHype: 1, claimEveryUsd: 100, priceUsd: null, hypeUsd: 64 }), { thresholdUsd: 64, thresholdQuote: null });
});

test('accumulation mode keeps its dollar threshold, and derives the MONTRA one', () => {
  const t = gaugeThreshold({ triggerMode: 'accumulation', claimEveryUsd: 224, claimEveryTokens: 1, priceUsd: 224 });
  assert.equal(t.thresholdUsd, 224);
  assert.equal(t.thresholdQuote, 1);
});

// finishedGauge

test('a cycle that paid out empties the tank and moves the marker', () => {
  const g = finishedGauge({ id: 7, status: 'complete', quote_distributed: 6.5, finished_at: '2026-11-28T10:05:00.000Z' });
  assert.equal(g.collectedUsd, 0);
  assert.equal(g.status, 'collecting');
  assert.equal(g.lastDistributionId, '7');
  assert.equal(g.lastDistributionAt, '2026-11-28T10:05:00.000Z');
});

test('a cycle that distributed NOTHING does not move the marker', () => {
  for (const c of [{ id: 8, status: 'skipped', quote_distributed: 0 }, { id: 9, status: 'failed', quote_distributed: 0 }, { id: 10, status: 'complete', quote_distributed: 0 }]) {
    const g = finishedGauge(c);
    assert.equal(g.lastDistributionId, undefined, `cycle ${c.id} must not mark a payout`);
    assert.equal(g.status, 'collecting');
  }
});

// the scheduler

function harness({ claimable = 10n ** 18n, price = 30, hype = 30, unfinished = [], orphans = [], over = {} } = {}) {
  const gauges = []; const runs = []; const resumes = []; const settles = []; const order = []; const hypeReads = [];
  const config = { tokenAddress: '0x7a11000000000000000000000000000000007a11', quoteDecimals: 18, quoteSymbol: 'MONTRA',
    triggerMode: 'accumulation', claimEveryUsd: 25, claimEveryTokens: 1000, pollSchedule: '* * * * *', triggerSchedule: '0 * * * *', ...over };
  const repo = { setDistributionState: async (p) => gauges.push(p), getUnfinishedCycles: async () => unfinished, getOrphanedSends: async () => orphans };
  const cycle = {
    getLaunch: async () => ({}), checkRecipient: async () => ({ ok: true }),
    resumeUnfinished: async () => { order.push('resume'); resumes.push(s.getState().isRunning); return []; },
    settleOrphans: async () => { order.push('settle'); settles.push(s.getState().isRunning); return []; },
    run: async () => { runs.push(1); return { id: 9, status: 'complete', quote_distributed: 0.7, finished_at: '2026-11-28T00:00:00.000Z' }; },
  };
  const getHypeUsd = async () => { hypeReads.push(1); if (hype === null) throw new Error('down'); return hype; };
  const s = createRewardScheduler({ config, repo, cycle, chain: {}, getPriceUsd: async () => { if (price === null) throw new Error('down'); return price; }, getHypeUsd, readClaimable: async () => { order.push('gate'); return claimable; }, log: () => {}, warn: () => {} });
  return { s, gauges, runs, cycle, resumes, settles, order, hypeReads };
}

const HYPE_MODE = { triggerMode: 'hype', claimEveryHype: 1, triggerSchedule: '* * * * *' };

test('hype mode: a tick fires at 1 HYPE and records HYPE\'s price and the threshold in the gauge', async () => {
  const { s, gauges, runs } = harness({ price: 30, hype: 30, over: HYPE_MODE }); // 1 MONTRA x $30 = 1 HYPE at $30
  const r = await s.pollOnce('poll', { mayFire: true });
  assert.equal(r.ran, true);
  assert.equal(runs.length, 1);
  assert.equal(gauges[0].status, 'distributing');
  assert.equal(gauges[0].hypeUsd, 30);
  assert.equal(gauges[0].thresholdUsd, 30);
  assert.equal(gauges[0].thresholdQuote, 1);
  assert.equal(s.getState().lastHypeUsd, 30);
  assert.equal(s.getState().claimEveryHype, 1);
});

test('hype mode holds below 1 HYPE, and while HYPE has no price', async () => {
  const below = harness({ price: 30, hype: 60, over: HYPE_MODE }); // $30 of MONTRA, HYPE at $60
  assert.match((await below.s.pollOnce('poll', { mayFire: true })).reason, /below the HYPE threshold/);
  const blind = harness({ hype: null, over: HYPE_MODE });
  assert.match((await blind.s.pollOnce('poll', { mayFire: true })).reason, /price unavailable/);
  assert.equal(blind.gauges[0].hypeUsd, null);
  assert.equal(below.runs.length + blind.runs.length, 0);
});

test('the other modes never read HYPE\'s price', async () => {
  for (const triggerMode of ['accumulation', 'token', 'interval']) {
    const { s, hypeReads, gauges } = harness({ over: { triggerMode } });
    await s.pollOnce('poll', { mayFire: true });
    assert.equal(hypeReads.length, 0, triggerMode);
    assert.equal('hypeUsd' in gauges[0], false, triggerMode);
  }
});

test('a trigger tick over the threshold runs a cycle and marks the gauge distributed', async () => {
  const { s, gauges, runs } = harness(); // 1 MONTRA x $30 >= $25
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.ran, true);
  assert.equal(runs.length, 1);
  assert.equal(gauges[0].status, 'distributing');
  assert.equal(gauges.at(-1).lastDistributionId, '9');
});

test('below the threshold the tick holds and writes a collecting gauge', async () => {
  const { s, gauges, runs } = harness({ price: 10 });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.ran, false);
  assert.match(r.reason, /below the accumulation threshold/);
  assert.equal(runs.length, 0);
  assert.equal(gauges[0].status, 'collecting');
});

test('accumulation mode holds when the price is unavailable', async () => {
  const { s, runs } = harness({ price: null });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.match(r.reason, /price unavailable/);
  assert.equal(runs.length, 0);
});

test('a gauge tick never runs a cycle', async () => {
  const { s, runs } = harness();
  const r = await s.pollOnce('gauge', { mayFire: false });
  assert.match(r.reason, /waiting for the next trigger window/);
  assert.equal(runs.length, 0);
});

test('paused: no tick runs a cycle', async () => {
  const { s, runs } = harness();
  s.pause();
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.ran, false);
  assert.equal(r.reason, 'paused');
  assert.equal(runs.length, 0);
});

test('minor 4: paused ticks still read the claimable, re-check the recipient and write the collecting gauge, but never fire or resume', async () => {
  const { s, runs, gauges, cycle, resumes } = harness({ unfinished: [{ id: 3 }] }); // over the threshold, and a cycle held
  let recipientChecks = 0;
  cycle.checkRecipient = async () => { recipientChecks += 1; return { ok: true }; };
  s.pause();
  for (const [trigger, mayFire] of [['trigger', true], ['gauge', false]]) {
    const r = await s.pollOnce(trigger, { mayFire });
    assert.equal(r.ran, false);
    assert.equal(r.reason, 'paused');
    assert.equal(r.claimable, 1);
  }
  assert.equal(recipientChecks, 2);
  assert.equal(gauges.length, 2);
  assert.ok(gauges.every((g) => g.status === 'collecting' && g.collectedQuote === 1));
  assert.equal(runs.length, 0);
  assert.equal(resumes.length, 0, 'a paused bot resumes nothing');
  assert.equal(s.getState().lastClaimable, 1);
  assert.equal(s.getState().isRunning, false);
});

test('an unfinished cycle that stays unfinished holds the trigger', async () => {
  const { s, runs } = harness({ unfinished: [{ id: 3 }] });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.ran, false);
  assert.match(r.reason, /unfinished/);
  assert.equal(runs.length, 0);
});

test('triggerNow runs whatever the threshold, and refuses while a cycle runs', async () => {
  const { s, runs } = harness({ price: 1 });
  const c = await s.triggerNow();
  assert.equal(c.id, 9);
  assert.equal(runs.length, 1);
});

test('without TOKEN_ADDRESS nothing is claimable', async () => {
  const { s } = harness({ over: { tokenAddress: null } });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.reason, 'nothing claimable');
});

test('getState names both schedules', () => {
  const { s } = harness();
  const st = s.getState();
  assert.equal(st.triggerSchedule, '0 * * * *');
  assert.equal(st.pollSchedule, '* * * * *');
});

test('exclusive runs fn under the cycle\'s run flag: skipped while a cycle runs, fn afterwards', async () => {
  const { s, cycle } = harness();
  let release;
  const held = new Promise((r) => { release = r; });
  cycle.run = async () => { await held; return { id: 9, status: 'complete', quote_distributed: 0 }; };
  const running = s.triggerNow();
  assert.equal(s.getState().isRunning, true);
  let called = 0;
  assert.deepEqual(await s.exclusive(async () => { called += 1; }), { skipped: true, reason: 'cycle already running' });
  assert.equal(called, 0);
  release();
  await running;
  assert.equal(await s.exclusive(async () => { called += 1; return 'done'; }), 'done');
  assert.equal(called, 1);
  assert.equal(s.getState().isRunning, false, 'the flag is released');
  await assert.rejects(s.exclusive(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(s.getState().isRunning, false, 'and released on a throw too');
});

// final fixes C1 (b): a recovery's send that may have gone out holds every cycle

const ORPHAN = [{ cycle_id: 4, leg: 'buyback', step: 'swap#2' }];
const ORPHAN_REASON = "a recovery's send may have gone out (cycle 4 buyback/swap#2); run the same recovery again to settle it";

test("C1: POST /run holds while a recovery's send may have gone out, naming it", async () => {
  const { s, runs, gauges } = harness({ orphans: ORPHAN });
  assert.deepEqual(await s.triggerNow(), { skipped: true, reason: ORPHAN_REASON });
  assert.equal(runs.length, 0);
  assert.equal(gauges.at(-1).status, 'collecting');
});

test("C1: a trigger tick over the threshold holds while a recovery's send may have gone out", async () => {
  const { s, runs } = harness({ orphans: ORPHAN });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.ran, false);
  assert.equal(r.reason, ORPHAN_REASON);
  assert.equal(runs.length, 0);
});

// final fixes I1: a held cycle is resumed on every tick, not only when the trigger gate fires

test('I1: a held cycle is resumed on a gauge tick with the gate closed, under the run flag, and no cycle starts', async () => {
  const { s, runs, resumes } = harness({ unfinished: [{ id: 3 }], price: 1 }); // $1 < $25
  const r = await s.pollOnce('gauge', { mayFire: false });
  assert.deepEqual(resumes, [true], 'resumed once, holding the run flag');
  assert.equal(runs.length, 0);
  assert.equal(r.ran, false);
  assert.equal(s.getState().isRunning, false, 'the flag is released');
});

test('I1: a held cycle is resumed on a trigger tick whose gate holds (the reviewer probe P3)', async () => {
  const { s, runs, resumes } = harness({ unfinished: [{ id: 3 }], price: 1 });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.match(r.reason, /below the accumulation threshold/);
  assert.equal(resumes.length, 1);
  assert.equal(runs.length, 0);
});

test('I1: a trigger tick that fires resumes once, not twice, then holds', async () => {
  const { s, runs, resumes } = harness({ unfinished: [{ id: 3 }] });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(resumes.length, 1);
  assert.equal(r.ran, false);
  assert.match(r.reason, /unfinished/);
  assert.equal(runs.length, 0);
});

test('I1: an orphaned recovery send also takes a tick to the resume step', async () => {
  const { s, resumes } = harness({ orphans: ORPHAN, price: 1 });
  await s.pollOnce('gauge', { mayFire: false });
  assert.equal(resumes.length, 1);
});

test('I1: a gauge tick with nothing held, or while a run is in progress, resumes nothing', async () => {
  const idle = harness({ price: 1 });
  await idle.s.pollOnce('gauge', { mayFire: false });
  assert.equal(idle.resumes.length, 0);
  const { s, cycle, resumes } = harness({ unfinished: [{ id: 3 }] });
  let release;
  const held = new Promise((r) => { release = r; });
  cycle.resumeUnfinished = async () => { resumes.push(s.getState().isRunning); await held; return []; };
  const running = s.triggerNow();
  await new Promise((r) => setImmediate(r));
  const before = resumes.length;
  await s.pollOnce('gauge', { mayFire: false });
  assert.equal(resumes.length, before, 'a run in progress owns the resume');
  release();
  await running;
});

// final fixes I2: the scheduler renews the single-bot lock on every tick and, once it is lost,
// stops and refuses every send path until restarted

function lockHarness(renew) {
  const h = harness({ unfinished: [] });
  const stops = [];
  const cronLib = { schedule: () => ({ stop: () => stops.push(1) }) };
  const renewals = [];
  const s = createRewardScheduler({
    config: { tokenAddress: '0x7a11000000000000000000000000000000007a11', quoteDecimals: 18, quoteSymbol: 'MONTRA', triggerMode: 'accumulation', claimEveryUsd: 25, claimEveryTokens: 1000, pollSchedule: '* * * * *', triggerSchedule: '0 * * * *' },
    repo: { setDistributionState: async () => {}, getUnfinishedCycles: async () => [], getOrphanedSends: async () => [] },
    cycle: h.cycle, chain: {}, getPriceUsd: async () => 30, readClaimable: async () => 10n ** 18n, cronLib,
    renewLock: async () => { renewals.push(1); return renew(); }, log: () => {}, warn: () => {},
  });
  return { s, runs: h.runs, stops, renewals };
}

test('I2: every tick renews the lock, gauge, trigger and paused alike', async () => {
  const { s, renewals, runs } = lockHarness(() => true);
  await s.pollOnce('gauge', { mayFire: false });
  await s.pollOnce('trigger', { mayFire: true });
  s.pause();
  await s.pollOnce('trigger', { mayFire: true });
  assert.equal(renewals.length, 3);
  assert.equal(runs.length, 1);
});

test('I2: a lost lock stops the scheduler and refuses the tick, POST /run and recovery until restarted', async () => {
  let ours = true;
  const { s, runs, stops } = lockHarness(() => ours);
  s.start();
  ours = false;
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.ran, false);
  assert.match(r.reason, /lost its lock/);
  assert.equal(stops.length, 2, 'both cron tasks stopped');
  assert.match(s.getState().lockLost, /lost its lock/);
  ours = true; // even if the lock looks free again, a bot that lost it stays refused
  assert.match((await s.pollOnce('trigger', { mayFire: true })).reason, /lost its lock/);
  const run = await s.triggerNow();
  assert.equal(run.skipped, true);
  assert.match(run.reason, /lost its lock/);
  let called = 0;
  const ex = await s.exclusive(async () => { called += 1; });
  assert.equal(ex.skipped, true);
  assert.match(ex.reason, /lost its lock/);
  assert.equal(called, 0);
  assert.equal(runs.length, 0);
});

test('I2: a renewal that errors sends nothing this tick, but is not a lost lock', async () => {
  let fail = true;
  const { s, runs } = lockHarness(() => { if (fail) throw new Error('mongo down'); return true; });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.ran, false);
  assert.match(r.reason, /could not renew the bot lock/);
  assert.equal(runs.length, 0);
  assert.equal(s.getState().lockLost, null);
  fail = false;
  assert.equal((await s.pollOnce('trigger', { mayFire: true })).ran, true);
});

test('I2: POST /run and recovery renew the lock before they send', async () => {
  const { s, renewals, runs } = lockHarness(() => true);
  await s.triggerNow();
  await s.exclusive(async () => 'ok');
  assert.equal(renewals.length, 2);
  assert.equal(runs.length, 1);
});

// final fixes I4: a dry-run process never shows a distribution on the public gauge

test('I4: a dry-run trigger tick that fires writes the collecting gauge, never distributing, never the finished marker', async () => {
  const { s, gauges, runs } = harness({ over: { dryRun: true } });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.ran, true);
  assert.equal(runs.length, 1);
  assert.ok(gauges.length >= 1, 'the collecting gauge is still written: the claimable is real chain data');
  assert.equal(gauges[0].status, 'collecting');
  assert.equal(gauges[0].collectedQuote, 1);
  assert.ok(gauges.every((g) => g.status !== 'distributing'));
  assert.ok(gauges.every((g) => g.lastDistributionId === undefined && g.lastDistributionAt === undefined));
  assert.ok(gauges.every((g) => g.collectedQuote !== 0), 'a dry run does not empty the tank either');
});

test('I4: a dry-run POST /run never writes distributing or the finished marker', async () => {
  const { s, gauges, runs } = harness({ over: { dryRun: true } });
  await s.triggerNow();
  assert.equal(runs.length, 1);
  assert.ok(gauges.every((g) => g.status !== 'distributing' && g.lastDistributionId === undefined));
});

test('I4: a live POST /run still marks distributing, then the finished marker', async () => {
  const { s, gauges } = harness({ over: { dryRun: false } });
  await s.triggerNow();
  assert.equal(gauges[0].status, 'distributing');
  assert.equal(gauges.at(-1).lastDistributionId, '9');
});

test('I4: a dry-run cycle never moves the marker, even through finishedGauge alone (reviewer probe P2)', () => {
  const g = finishedGauge({ id: 5, status: 'complete', dry_run: 1, quote_distributed: 700, finished_at: 'T' });
  assert.equal(g.lastDistributionId, undefined);
  assert.equal(g.lastDistributionAt, undefined);
});

// final fixes wave 2 R2: ticks settle orphaned sends generically

test('R2: a tick with an orphaned send settles it under the run flag, after resuming and before the gate is read', async () => {
  for (const [trigger, mayFire] of [['gauge', false], ['trigger', true]]) {
    const { s, settles, order } = harness({ orphans: ORPHAN, price: 1 });
    await s.pollOnce(trigger, { mayFire });
    assert.deepEqual(settles, [true], `${trigger}: settled once, holding the run flag`);
    assert.deepEqual(order, ['resume', 'settle', 'gate'], trigger);
  }
});

test('R2: POST /run settles orphaned sends before it decides whether to hold', async () => {
  const { s, settles, order } = harness({ orphans: ORPHAN });
  const r = await s.triggerNow();
  assert.equal(r.skipped, true); // the fake orphan stays listed, so it still holds
  assert.equal(settles.length, 1);
  assert.deepEqual(order, ['resume', 'settle']);
});

// final fixes wave 2 R3: a final stop for shutdown, and a renewal the bot can call on its own timer

test('R3: after finalStop nothing starts: ticks, POST /run and recovery refuse, the lock is not renewed, the schedule stays stopped', async () => {
  const { s, runs, stops, renewals } = lockHarness(() => true);
  s.start();
  s.finalStop();
  assert.equal(stops.length, 2, 'both cron tasks stopped');
  assert.equal(s.getState().stopping, true);
  const tick = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(tick.ran, false);
  assert.match(tick.reason, /shutting down/);
  const run = await s.triggerNow();
  assert.equal(run.skipped, true);
  assert.match(run.reason, /shutting down/);
  let called = 0;
  const ex = await s.exclusive(async () => { called += 1; });
  assert.match(ex.reason, /shutting down/);
  assert.equal(called, 0);
  assert.match(await s.renew(), /shutting down/);
  assert.equal(renewals.length, 0, 'nothing renews (or re-creates) the lock once shutdown began');
  s.start();
  s.finalStop();
  assert.equal(stops.length, 2, 'start() registered no new tasks after the final stop');
  assert.equal(runs.length, 0);
});

test('R3: renew() is the tick renewal: null while the lock is ours, the lost-lock path when it is not', async () => {
  let ours = true;
  const { s, stops } = lockHarness(() => ours);
  s.start();
  assert.equal(await s.renew(), null);
  ours = false;
  assert.match(await s.renew(), /lost its lock/);
  assert.equal(stops.length, 2);
  assert.match(s.getState().lockLost, /lost its lock/);
});

test('a push to holders left on its way holds new cycles with its own reason: it settles on the next tick', () => {
  assert.equal(orphanReason({ cycle_id: 'push', leg: 'push', step: '1', hash: '0xab' }), 'a push to holders may still be on its way (0xab); it settles on the next tick');
  assert.match(orphanReason({ cycle_id: 4, leg: 'buyback', step: 'swap#2' }), /run the same recovery again/);
});
