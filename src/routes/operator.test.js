'use strict';

process.env.DRY_RUN = 'true';
process.env.API_KEY = 'test-key';

const test = require('node:test');
const assert = require('node:assert');
const { buildStatus } = require('./operator');
const { buildApp } = require('../../bot');

const config = {
  dryRun: true, tokenSymbol: 'MOON', quoteSymbol: 'MONTRA', triggerMode: 'accumulation',
  claimEveryHype: 1, claimEveryTokens: 1, claimEveryUsd: 25, triggerSchedule: '0 * * * *', pollSchedule: '*/5 * * * *',
  rewardPct: 70, burnPct: 20, gasPct: 10, devPct: 0, devPayoutAddress: null,
  gasReserveHype: 0.05, gasCeilingHype: 0.5, quoteDecimals: 18, tokenDecimals: 18,
};

test('buildStatus with every input null gives nulls, not zeros', () => {
  const s = buildStatus({ config });
  assert.strictEqual(s.feeRecipientOk, null);
  assert.strictEqual(s.creatorFeeRecipient, null);
  assert.strictEqual(s.claimableQuote, null);
  assert.strictEqual(s.claimableUsd, null);
  assert.strictEqual(s.montraPriceUsd, null);
  assert.strictEqual(s.wallet.hypeBalance, null);
  assert.strictEqual(s.wallet.montraBalance, null);
  assert.strictEqual(s.wallet.address, null);
  assert.strictEqual(s.launch, null);
  assert.deepStrictEqual(s.unfinishedCycles, []);
  assert.strictEqual(s.unsettledSends, 0);
  assert.deepStrictEqual(s.failedLegs, []);
  assert.strictEqual(s.lastCycle, null);
  assert.strictEqual(s.scheduler, null);
  assert.strictEqual(s.dryRun, true);
  assert.strictEqual(s.tokenSymbol, 'MOON');
  assert.strictEqual(s.rewardSymbol, 'MONTRA');
  assert.deepStrictEqual(s.split, { rewardPct: 70, burnPct: 20, gasPct: 10, devPct: 0, devPayoutAddress: null });
  assert.deepStrictEqual(s.trigger, { mode: 'accumulation', claimEveryHype: 1, claimEveryTokens: 1, claimEveryUsd: 25, schedule: '0 * * * *', pollSchedule: '*/5 * * * *' });
});

test('buildStatus converts base units and maps failed legs', () => {
  const s = buildStatus({
    config, walletAddress: '0xabc', ephemeral: false,
    hype: 2n * 10n ** 18n, montra: 3n * 10n ** 18n, claimable: 5n * 10n ** 17n, priceUsd: 4,
    feeCheck: { ok: false, actual: '0xdef' },
    launch: { moontra: { token: '0xt', poolId: '0xp', hook: '0xh' } }, problems: ['bad hook'],
    unfinished: [{ id: 7 }], unsettled: [{}, {}],
    failedLegs: [{ cycle_id: 7, name: 'burn', detail: { error: 'boom' }, created_at: 'T' }],
    lastCycle: { id: 8, status: 'running', note: 'waiting on a send', error: null, finished_at: null, steps: [{ name: 'claim' }], split_raw: { reward: '1' } },
    scheduler: { getState: () => ({ paused: false }) },
  });
  assert.deepStrictEqual(s.lastCycle, { id: 8, status: 'running', note: 'waiting on a send', error: null, finished_at: null });
  assert.strictEqual(s.wallet.hypeBalance, 2);
  assert.strictEqual(s.wallet.montraBalance, 3);
  assert.strictEqual(s.claimableQuote, 0.5);
  assert.strictEqual(s.claimableUsd, 2);
  assert.strictEqual(s.montraPriceUsd, 4);
  assert.strictEqual(s.feeRecipientOk, false);
  assert.strictEqual(s.creatorFeeRecipient, '0xdef');
  assert.deepStrictEqual(s.launch, { token: '0xt', poolId: '0xp', hook: '0xh', trustProblems: ['bad hook'] });
  assert.deepStrictEqual(s.unfinishedCycles, [7]);
  assert.strictEqual(s.unsettledSends, 2);
  assert.deepStrictEqual(s.failedLegs, [{ cycleId: 7, leg: 'burn', error: 'boom', at: 'T' }]);
  assert.deepStrictEqual(s.scheduler, { paused: false });
});

async function withApp(deps, fn) {
  const app = buildApp({ config, repo: {}, chain: {}, getPriceUsd: async () => null, ...deps });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, body, key = 'test-key') => fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try { await fn(call); } finally { server.close(); }
}

const busy = { skipped: true, reason: 'cycle already running' };

test('the router needs the API key; a run during a cycle is a 409', async () => {
  const scheduler = { triggerNow: async () => busy };
  await withApp({ scheduler }, async (call) => {
    assert.strictEqual((await call('POST', '/run', undefined, null)).status, 401);
    const r = await call('POST', '/run');
    assert.strictEqual(r.status, 409);
    assert.deepStrictEqual(r.body, busy);
  });
});

test('pause and resume answer with the scheduler state; unknown is 404', async () => {
  const scheduler = { pause: () => ({ paused: true }), resume: () => ({ paused: false }) };
  await withApp({ scheduler }, async (call) => {
    assert.deepStrictEqual((await call('POST', '/pause')).body, { paused: true });
    assert.deepStrictEqual((await call('POST', '/resume')).body, { paused: false });
    assert.strictEqual((await call('GET', '/nope')).status, 404);
  });
});

test('POST /recover: 400 without confirm or with bad fields', async () => {
  const scheduler = { exclusive: async () => { throw new Error('must not run'); } };
  await withApp({ scheduler }, async (call) => {
    assert.strictEqual((await call('POST', '/recover', { cycle: 3, leg: 'burn' })).status, 400);
    assert.strictEqual((await call('POST', '/recover', { cycle: 3, leg: 'burn', confirm: 'yes' })).status, 400);
    assert.strictEqual((await call('POST', '/recover', { cycle: 'x', leg: 'burn', confirm: true })).status, 400);
    assert.strictEqual((await call('POST', '/recover', { cycle: 3, leg: 'swap', confirm: true })).status, 400);
  });
});

test('POST /recover: 409 while a cycle runs', async () => {
  const scheduler = { exclusive: async () => busy };
  await withApp({ scheduler }, async (call) => {
    const r = await call('POST', '/recover', { cycle: 3, leg: 'burn', confirm: true });
    assert.strictEqual(r.status, 409);
    assert.deepStrictEqual(r.body, busy);
  });
});

test('POST /recover: 422 carries the message retryLeg refused with', async () => {
  const scheduler = { exclusive: (fn) => fn() };
  const cycle = { retryLeg: async () => { throw new Error('cycle 3 has no failed burn leg'); } };
  await withApp({ scheduler, cycle }, async (call) => {
    const r = await call('POST', '/recover', { cycle: 3, leg: 'burn', confirm: true });
    assert.strictEqual(r.status, 422);
    assert.deepStrictEqual(r.body, { error: 'cycle 3 has no failed burn leg' });
  });
});

test('POST /recover: 200 passes cycle and leg through', async () => {
  const seen = [];
  const scheduler = { exclusive: (fn) => fn() };
  const cycle = { retryLeg: async (id, leg) => { seen.push([id, leg]); return { leg, status: 'done', cycle: { id } }; } };
  await withApp({ scheduler, cycle }, async (call) => {
    const r = await call('POST', '/recover', { cycle: 3, leg: 'burn', confirm: true });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body, { leg: 'burn', status: 'done', cycle: { id: 3 } });
    assert.deepStrictEqual(seen, [[3, 'burn']]);
  });
});

test('GET /status survives every read failing', async () => {
  const boom = async () => { throw new Error('rpc dead'); };
  const cycle = { lastFeeCheck: () => null, getLaunch: boom };
  const repo = { getUnfinishedCycles: boom, getUnsettledSends: boom, getFailedLegs: boom, getLastCycle: boom };
  const chain = { wallet: { address: '0xabc' }, read: { call: boom }, addresses: boom };
  await withApp({ cycle, repo, chain, getPriceUsd: boom, scheduler: { getState: () => ({}) }, config: { ...config, tokenAddress: '0x1', walletIsEphemeral: false } }, async (call) => {
    const r = await call('GET', '/status');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.wallet.hypeBalance, null);
    assert.strictEqual(r.body.claimableQuote, null);
    assert.strictEqual(r.body.launch, null);
    assert.strictEqual(r.body.lastCycle, null);
  });
});

test('GET /status serves the last cycle, its note and error', async () => {
  const none = async () => null;
  const cycle = { lastFeeCheck: () => null };
  const repo = {
    getUnfinishedCycles: async () => [{ id: 12 }], getUnsettledSends: async () => [{}], getFailedLegs: async () => [],
    getLastCycle: async () => ({ id: 12, status: 'running', note: 'waiting on a send that may have gone out (0xab)', error: null, finished_at: null, steps: [] }),
  };
  const chain = { wallet: { address: '0xabc' }, read: { call: none }, addresses: none };
  await withApp({ cycle, repo, chain, getPriceUsd: none, scheduler: { getState: () => ({}) }, config: { ...config, tokenAddress: null, walletIsEphemeral: false } }, async (call) => {
    const r = await call('GET', '/status');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.lastCycle, { id: 12, status: 'running', note: 'waiting on a send that may have gone out (0xab)', error: null, finished_at: null });
    assert.deepStrictEqual(r.body.unfinishedCycles, [12]);
    assert.strictEqual(r.body.unsettledSends, 1);
  });
});
