'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, Transaction } = require('ethers');
const { A, TEST_KEY, montraWorld, testConfig, testContext, memorySends } = require('../../test/helpers/montra');
const { HOOK, TOKEN, ERC20 } = require('../montra/abi');
const { loadLaunch } = require('./launch');
const { runStep, ledgerSignature } = require('./steps');
const { claim } = require('./claim');
const { payHolders } = require('./reward');
const { payDev } = require('./devpayout');

const { fakeClock } = require('../../test/helpers/clock');

const wallet = new Wallet(TEST_KEY);
async function setup(opts = {}, cfg = {}) {
  const world = montraWorld({ wallet: wallet.address, ...opts });
  const repo = memorySends();
  const clock = fakeClock();
  const ctx = testContext({ world, wallet, repo, config: testConfig(cfg), clock });
  return { world, repo, ctx, clock, launch: await loadLaunch(ctx) };
}

test('claim pays the wallet; the amount is the log, not the wallet balance', async () => {
  const { world, ctx, launch } = await setup({ claimable: 700n });
  world.setBalance(A.montra, wallet.address, 5000n); // MONTRA the dev already holds
  const r = await claim(ctx, { cycleId: 1, launch });
  assert.equal(r.amount, 700n);
  const tx = world.sent[0].tx;
  assert.equal(tx.to, A.hook);
  const args = HOOK.decodeFunctionData('claim', tx.data);
  assert.equal(args[0], launch.moontra.poolId);
  assert.equal(args[1], wallet.address);
  assert.equal(tx.maxPriorityFeePerGas, 0n);
});

test('claim in dry run simulates with eth_call and broadcasts nothing', async () => {
  const { world, ctx, launch } = await setup({ claimable: 700n }, { dryRun: true });
  const r = await claim(ctx, { cycleId: 1, launch });
  assert.equal(r.amount, 700n);
  assert.equal(r.dryRun, true);
  assert.equal(world.attempts.length, 0);
  assert.match(ledgerSignature(r), /^dry_0x[0-9a-f]{64}$/);
});

test('a claim from a wallet that is not the recipient is refused, recorded refused', async () => {
  const { ctx, launch, repo } = await setup({ claimable: 700n, recipient: A.dead });
  await assert.rejects(claim(ctx, { cycleId: 1, launch }));
  const rec = await repo.findSend({ cycleId: 1, leg: 'claim', step: 'claim' });
  assert.equal(rec.status, 'refused');
});

test('runStep: a mined send is not sent again; its receipt is re-read', async () => {
  const { world, ctx, launch } = await setup({ claimable: 700n });
  const first = await claim(ctx, { cycleId: 1, launch });
  const again = await claim(ctx, { cycleId: 1, launch });
  assert.equal(world.sent.length, 1);
  assert.equal(again.resumed, true);
  assert.equal(again.amount, first.amount);
});

test('runStep: signed bytes left by a crash are re-sent exactly, never re-signed', async () => {
  const { world, ctx, repo } = await setup();
  const raw = await wallet.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: A.moontra, data: TOKEN.encodeFunctionData('distribute'), value: 0n, gasLimit: 300000n, maxPriorityFeePerGas: 0n, maxFeePerGas: 10n ** 9n });
  const hash = Transaction.from(raw).hash;
  await repo.recordSend({ cycleId: 2, leg: 'reward', step: 'distribute', status: 'signed', raw, hash, nonce: 0, dryRun: false });
  const r = await runStep(ctx, { cycleId: 2, leg: 'reward', step: 'distribute', kind: 'trade', cap: 300000n, build: async () => { throw new Error('must not build'); } });
  assert.equal(r.hash, hash);
  assert.equal(world.attempts[0].raw, raw);
  assert.equal((await repo.findSend({ cycleId: 2, leg: 'reward', step: 'distribute' })).status, 'mined');
});

test('runStep: live gas limit is the estimate plus 30%; dry run uses the cap', async () => {
  const live = await setup();
  await runStep(live.ctx, { cycleId: 3, leg: 'x', step: 'y', kind: 'trade', cap: 999999n, build: async () => ({ to: A.moontra, data: TOKEN.encodeFunctionData('distribute'), value: 0n }) });
  assert.equal(live.world.sent[0].tx.gasLimit, 78000n); // fakeChain estimates 60,000
});

test('payHolders sends MONTRA to the token, then distribute(); received comes from the log', async () => {
  const { world, ctx, launch } = await setup();
  world.setBalance(A.montra, wallet.address, 1000n);
  const r = await payHolders(ctx, { cycleId: 4, launch, amount: 700n });
  const [t, d] = world.sent.map((s) => s.tx);
  assert.equal(t.to, A.montra);
  assert.deepEqual([...ERC20.decodeFunctionData('transfer', t.data)], [A.moontra, 700n]);
  assert.equal(d.to, A.moontra);
  assert.equal(d.data, TOKEN.encodeFunctionData('distribute'));
  assert.equal(r.received, 700n);
  assert.equal(r.parked, false);
});

test('payHolders marks a distribution Montra parked (no RewardsDistributed) as parked', async () => {
  const { world, ctx, launch } = await setup();
  world.setBalance(A.montra, wallet.address, 1000n);
  world.state.distributeParks = true;
  const r = await payHolders(ctx, { cycleId: 5, launch, amount: 700n });
  assert.equal(r.parked, true);
  assert.equal(r.received, null);
});

test('payDev skips without an address or with nothing to pay, else transfers MONTRA', async () => {
  const { world, ctx } = await setup();
  assert.equal((await payDev(ctx, { cycleId: 6, amount: 5n, to: null })).skipped, true);
  assert.equal((await payDev(ctx, { cycleId: 6, amount: 0n, to: A.dead })).skipped, true);
  world.setBalance(A.montra, wallet.address, 5n);
  const r = await payDev(ctx, { cycleId: 6, amount: 5n, to: A.dead });
  assert.equal(r.skipped, false);
  assert.deepEqual([...ERC20.decodeFunctionData('transfer', world.sent[0].tx.data)], [A.dead, 5n]);
});

test('a suffix keeps a retry\'s sends apart from the first attempt\'s', async () => {
  const { world, ctx, launch, repo } = await setup();
  world.setBalance(A.montra, wallet.address, 2000n);
  await payHolders(ctx, { cycleId: 7, launch, amount: 700n });
  await payHolders(ctx, { cycleId: 7, launch, amount: 700n, suffix: '#2' });
  assert.equal(world.sent.length, 4);
  assert.ok(await repo.findSend({ cycleId: 7, leg: 'reward', step: 'transfer#2' }));
});

// ---- fix round 1: resume rules and the never-sign-twice binding rule ----
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { RpcError } = require('../rpc/client');
const { ALL_ERRORS } = require('../montra/abi');
const { claimedAmount } = require('./claim');
const { LegError } = require('./steps');

const distributeStep = (ctx, cycleId, extra = {}) => runStep(ctx, { cycleId, leg: 'reward', step: 'distribute', kind: 'trade', cap: 300000n, build: async () => ({ to: A.moontra, data: TOKEN.encodeFunctionData('distribute'), value: 0n }), ...extra });
async function signedRaw(nonce = 0) {
  const raw = await wallet.signTransaction({ type: 2, chainId: 99901, nonce, to: A.moontra, data: TOKEN.encodeFunctionData('distribute'), value: 0n, gasLimit: 300000n, maxPriorityFeePerGas: 0n, maxFeePerGas: 10n ** 9n });
  return { raw, hash: Transaction.from(raw).hash };
}
const row = (repo, cycleId) => repo.findSend({ cycleId, leg: 'reward', step: 'distribute' });

test('a failure after broadcast (recordSend throws on sent) leaves the row signed and the error maybeSent', async () => {
  const { ctx, repo } = await setup();
  const inner = repo.recordSend;
  repo.recordSend = async (r) => { if (r.status === 'sent') throw new Error('mongo down'); return inner(r); };
  await assert.rejects(distributeStep(ctx, 10), (e) => e.maybeSent === true && /mongo down/.test(e.message));
  assert.equal((await row(repo, 10)).status, 'signed');
});

test('runStep: a prior reverted send throws LegError and sends nothing', async () => {
  const { world, ctx, repo } = await setup();
  await repo.recordSend({ cycleId: 11, leg: 'reward', step: 'distribute', status: 'reverted', hash: '0x' + '11'.repeat(32), dryRun: false });
  await assert.rejects(distributeStep(ctx, 11), (e) => e instanceof LegError && /reverted/.test(e.message));
  assert.equal(world.attempts.length, 0);
});

test('runStep: a prior sent row with raw is re-sent with the identical bytes', async () => {
  const { world, ctx, repo } = await setup();
  const { raw, hash } = await signedRaw();
  await repo.recordSend({ cycleId: 12, leg: 'reward', step: 'distribute', status: 'sent', raw, hash, nonce: 0, dryRun: false });
  const r = await distributeStep(ctx, 12, { build: async () => { throw new Error('must not build'); } });
  assert.equal(r.hash, hash);
  assert.equal(r.resumed, true);
  assert.equal(world.attempts[0].raw, raw);
});

test('runStep: a prior refused row is built and sent fresh', async () => {
  const { world, ctx, repo } = await setup();
  await repo.recordSend({ cycleId: 13, leg: 'reward', step: 'distribute', status: 'refused', hash: null, dryRun: false, error: 'no' });
  const r = await distributeStep(ctx, 13);
  assert.equal(r.resumed, false);
  assert.equal(world.sent.length, 1);
  assert.equal((await row(repo, 13)).status, 'mined');
});

test('runStep: a prior dry-run row does not stop a live send', async () => {
  const { world, ctx, repo } = await setup();
  await repo.recordSend({ cycleId: 14, leg: 'reward', step: 'distribute', status: 'signed', hash: '0x' + '22'.repeat(32), nonce: 0, dryRun: true });
  await distributeStep(ctx, 14);
  assert.equal(world.sent.length, 1);
});

test('runStep: a live row that cannot be resumed is not rebuilt; the error is maybeSent', async () => {
  const { world, ctx, repo } = await setup();
  await repo.recordSend({ cycleId: 15, leg: 'reward', step: 'distribute', status: 'sent', hash: '0x' + '33'.repeat(32), nonce: 0, dryRun: false }); // no raw
  await assert.rejects(distributeStep(ctx, 15), (e) => e instanceof LegError && e.maybeSent === true && /cannot tell/.test(e.message));
  assert.equal(world.attempts.length, 0);
});

test('runStep: a resume that fails after the bytes are out is marked maybeSent', async () => {
  const { ctx, repo } = await setup();
  const { raw, hash } = await signedRaw();
  await repo.recordSend({ cycleId: 16, leg: 'reward', step: 'distribute', status: 'sent', raw, hash, nonce: 0, dryRun: false });
  ctx.sender = { resend: async () => { throw new Error('link down'); } };
  await assert.rejects(distributeStep(ctx, 16), (e) => e.maybeSent === true && /link down/.test(e.message));
});

test('runStep: a mined row whose receipt cannot be re-read is marked maybeSent', async () => {
  const { ctx, repo } = await setup();
  await repo.recordSend({ cycleId: 17, leg: 'reward', step: 'distribute', status: 'mined', hash: '0x' + '44'.repeat(32), dryRun: false });
  await assert.rejects(distributeStep(ctx, 17), (e) => e.maybeSent === true && /no receipt/.test(e.message));
});

test('a dry run never touches a live row', async () => {
  const { world, ctx, repo } = await setup({}, { dryRun: true });
  await repo.recordSend({ cycleId: 18, leg: 'reward', step: 'distribute', status: 'sent', raw: '0x01', hash: '0x' + '55'.repeat(32), nonce: 3, dryRun: false });
  const before = { ...(await row(repo, 18)) };
  await assert.rejects(distributeStep(ctx, 18), (e) => e.maybeSent === true && /a dry run must not touch it/.test(e.message));
  assert.deepEqual(await row(repo, 18), before);
  assert.equal(world.attempts.length, 0);
});

test('a dry run signs with the cap as its gas limit', async () => {
  const { ctx } = await setup({}, { dryRun: true });
  const real = ctx.sender.send;
  let signed;
  ctx.sender = { ...ctx.sender, send: async (a) => (signed = await real(a)) };
  const r = await distributeStep(ctx, 19, { cap: 123456n });
  assert.equal(r.dryRun, true);
  assert.equal(Transaction.from(signed.raw).gasLimit, 123456n);
});

test('an estimate that reverts with a decodable error is a LegError naming it, with no ledger row', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const data = ALL_ERRORS.encodeErrorResult('NotRecipient');
  const rpc = overlayRpc(world.rpc, { eth_estimateGas: async () => { throw new RpcError({ code: 3, message: 'execution reverted', data }); } });
  const repo = memorySends();
  const ctx = testContext({ world: { ...world, rpc }, wallet, repo, config: testConfig() });
  await assert.rejects(distributeStep(ctx, 20), (e) => e instanceof LegError && /NotRecipient/.test(e.message) && !e.maybeSent);
  assert.equal(repo.rows.size, 0);
  assert.equal(world.attempts.length, 0);
});

test('an estimate that fails without a revert says it could not estimate', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const rpc = overlayRpc(world.rpc, { eth_estimateGas: async () => { throw new Error('timeout'); } });
  const ctx = testContext({ world: { ...world, rpc }, wallet, repo: memorySends(), config: testConfig() });
  await assert.rejects(distributeStep(ctx, 21), (e) => e instanceof LegError && /could not estimate gas/.test(e.message));
});

test('claimedAmount ignores a log for another pool or another wallet', () => {
  const mk = (poolId, to, amount) => { const ev = HOOK.encodeEventLog('CreatorFeesClaimed', [poolId, to, amount]); return { address: A.hook, topics: ev.topics, data: ev.data }; };
  const mine = '0x' + 'aa'.repeat(32);
  const receipt = { logs: [mk('0x' + 'bb'.repeat(32), wallet.address, 5n), mk(mine, A.dead, 7n), mk(mine, wallet.address, 11n)] };
  assert.equal(claimedAmount(receipt, { hook: A.hook, poolId: mine, to: wallet.address }), 11n);
  assert.throws(() => claimedAmount({ logs: [mk(mine, A.dead, 7n)] }, { hook: A.hook, poolId: mine, to: wallet.address }), LegError);
});

// ---- final fixes C1: held bytes whose nonce another transaction took can never land ----
async function signedSelf(nonce) {
  // Any other use of the key at that nonce: a plain HYPE send to itself.
  return wallet.signTransaction({ type: 2, chainId: 99901, nonce, to: wallet.address, data: '0x', value: 0n, gasLimit: 21000n, maxPriorityFeePerGas: 0n, maxFeePerGas: 10n ** 9n });
}
const statuses = (repo) => {
  const seen = [];
  const inner = repo.recordSend;
  repo.recordSend = async (r) => { seen.push(r.status); return inner(r); };
  return seen;
};

// wave 2 R1: a drop is suspected first and confirmed only on a resume at least 60 s later.
test('runStep: held bytes whose nonce another transaction took are suspect first, dropped only 60 s later, then built fresh once', async () => {
  const { world, ctx, repo, clock } = await setup();
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ cycleId: 30, leg: 'reward', step: 'distribute', status: 'signed', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [await signedSelf(0)]); // lands at nonce 0
  const seen = statuses(repo);
  // First resume: only a suspicion. The row keeps its status, nothing is sent, the step stays held.
  await assert.rejects(distributeStep(ctx, 30), (e) => e.maybeSent === true && /looks dropped/.test(e.message) && e.hash === hash);
  let held = await row(repo, 30);
  assert.equal(held.status, 'signed');
  assert.equal(held.drop_suspect.hash, hash);
  assert.equal(held.drop_suspect.count, 1);
  assert.equal(held.drop_suspect.at, new Date(clock.now()).toISOString());
  assert.deepEqual(seen, []);
  // Under 60 s later: still waiting, still nothing sent.
  clock.advance(59_000);
  await assert.rejects(distributeStep(ctx, 30), (e) => e.maybeSent === true && /looks dropped/.test(e.message));
  assert.equal((await row(repo, 30)).status, 'signed');
  assert.equal(world.sent.length, 1, 'only the other transaction');
  // 60 s on, the same three reads say the same: dropped, and the step is built fresh once.
  clock.advance(1_000);
  const r = await distributeStep(ctx, 30);
  assert.equal(seen[0], 'dropped');
  assert.notEqual(r.hash, hash);
  assert.equal(r.resumed, false);
  assert.ok(!world.attempts.some((a) => a.raw === raw), 'the dead bytes are never re-sent');
  const fresh = world.sent.find((s) => s.hash === r.hash);
  assert.equal(fresh.tx.nonce, 1);
  assert.equal(world.sent.length, 2);
  held = await row(repo, 30);
  assert.equal(held.status, 'mined');
  assert.match(held.note, /dropped/);
  assert.match(held.note, new RegExp(hash));
  assert.equal(held.drop_suspect, undefined, 'the suspicion is cleared with the drop');
});

test('R1: bytes the node still knows (pending) are never suspect; they are re-sent identically', async () => {
  const { world, ctx, repo } = await setup({ onSend: () => ({ receipt: false }) });
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ cycleId: 35, leg: 'reward', step: 'distribute', status: 'sent', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [raw]); // taken, pending, no receipt yet
  await world.rpc.call('eth_sendRawTransaction', [await signedSelf(1)]);
  world.land(world.sent[1].hash); // a later nonce lands: the mined count (2) is past ours, but ours is pending
  await assert.rejects(distributeStep(ctx, 35, { build: async () => { throw new Error('must not build'); } }), (e) => e.maybeSent === true);
  const r = await row(repo, 35);
  assert.equal(r.drop_suspect, undefined);
  assert.notEqual(r.status, 'dropped');
  assert.ok(world.attempts.filter((a) => a.raw === raw).length >= 2, 'the identical bytes were re-sent');
});

test('R1: a suspicion is cleared when the node knows the transaction again', async () => {
  const { world, ctx, repo, clock } = await setup();
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ cycleId: 36, leg: 'reward', step: 'distribute', status: 'sent', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [raw]); // it landed...
  const lag = { receipt: true, tx: true };
  const lagging = overlayRpc(world.rpc, {
    eth_getTransactionReceipt: async (p, next) => (lag.receipt && p[0] === hash ? null : next()),
    eth_getTransactionByHash: async (p, next) => (lag.tx && p[0] === hash ? null : next()),
  });
  const ctx2 = testContext({ world: { ...world, rpc: lagging }, wallet, repo, config: testConfig(), clock });
  await assert.rejects(distributeStep(ctx2, 36), (e) => e.maybeSent === true && /looks dropped/.test(e.message)); // ...but this node has neither
  assert.equal((await row(repo, 36)).drop_suspect.hash, hash);
  clock.advance(61_000);
  lag.tx = false; // the node knows it now, the receipt read still lags
  await assert.rejects(distributeStep(ctx2, 36, { build: async () => { throw new Error('must not build'); } }), (e) => e.maybeSent === true);
  assert.equal((await row(repo, 36)).drop_suspect, undefined, 'cleared');
  lag.receipt = false;
  const r = await distributeStep(ctx, 36, { build: async () => { throw new Error('must not build'); } });
  assert.equal(r.hash, hash);
  assert.equal((await row(repo, 36)).status, 'mined');
});

test('R1: a suspicion recorded for other bytes does not count for new ones', async () => {
  const { world, ctx, repo, clock } = await setup();
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ cycleId: 37, leg: 'reward', step: 'distribute', status: 'signed', raw, hash, nonce: 0, dryRun: false });
  await repo.markDropSuspect({ cycleId: 37, leg: 'reward', step: 'distribute' }, { at: new Date(clock.now() - 3_600_000).toISOString(), count: 1, hash: '0x' + '77'.repeat(32) });
  await world.rpc.call('eth_sendRawTransaction', [await signedSelf(0)]);
  await assert.rejects(distributeStep(ctx, 37), (e) => e.maybeSent === true && /looks dropped/.test(e.message));
  const r = await row(repo, 37);
  assert.equal(r.status, 'signed', 'not dropped on an old suspicion of other bytes');
  assert.equal(r.drop_suspect.hash, hash);
});

test('R1: a transaction-by-hash read that fails leaves the step unfinished, never dropped', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const rpc = overlayRpc(world.rpc, { eth_getTransactionByHash: async () => { throw new Error('tx read failed'); } });
  const repo = memorySends();
  const ctx = testContext({ world: { ...world, rpc }, wallet, repo, config: testConfig() });
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ cycleId: 38, leg: 'reward', step: 'distribute', status: 'signed', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [await signedSelf(0)]);
  await assert.rejects(distributeStep(ctx, 38), (e) => e.maybeSent === true && /tx read failed/.test(e.message));
  const r = await row(repo, 38);
  assert.equal(r.status, 'signed');
  assert.equal(r.drop_suspect, undefined);
});

// The reviewer's N2 probe: a landed transfer whose receipt is read from a node a block behind.
async function heldTransfer() {
  let hold = true;
  const world = montraWorld({ wallet: wallet.address, onSend: (rec) => (hold && rec.tx.to === A.montra ? { receipt: false } : null) });
  world.setBalance(A.montra, wallet.address, 2000n * 10n ** 18n);
  const sends = memorySends();
  const clock = fakeClock();
  const launch = { moontra: { token: A.moontra } };
  const first = testContext({ world, wallet, repo: sends, config: testConfig(), clock });
  await assert.rejects(payHolders(first, { cycleId: 9, launch, amount: 700n * 10n ** 18n }), (e) => e.maybeSent === true);
  const held = await sends.findSend({ cycleId: 9, leg: 'reward', step: 'transfer' });
  assert.equal(held.status, 'sent');
  hold = false;
  world.land(held.hash); // it LANDED: the up-to-date node's count is now nonce + 1
  const transfers = () => world.sent.filter((s) => s.tx.to === A.montra && TOKEN.parseTransaction({ data: s.tx.data }).name === 'transfer');
  return { world, sends, clock, launch, held, transfers };
}

test('R1 (probe N2): a landed transfer whose receipt read lags is never dropped and never paid twice', async () => {
  const { world, sends, clock, launch, held, transfers } = await heldTransfer();
  let lagged = false;
  const read = overlayRpc(world.rpc, { eth_getTransactionReceipt: async (p, next) => {
    if (!lagged && p[0] === held.hash) { lagged = true; return null; }
    return next();
  } });
  const second = testContext({ world: { ...world, rpc: read }, wallet, repo: sends, config: testConfig(), clock });
  const r = await payHolders(second, { cycleId: 9, launch, amount: 700n * 10n ** 18n });
  assert.equal(transfers().length, 1, 'paid once');
  assert.equal(r.transfer.hash, held.hash);
  const row9 = await sends.findSend({ cycleId: 9, leg: 'reward', step: 'transfer' });
  assert.equal(row9.status, 'mined');
  assert.equal(row9.drop_suspect, undefined);
});

test('R1 (probe N2, worse): receipt and transaction both read from a lagging node: suspect, then settled mined, never re-signed', async () => {
  const { world, sends, clock, launch, held, transfers } = await heldTransfer();
  let lagging = true;
  const read = overlayRpc(world.rpc, {
    eth_getTransactionReceipt: async (p, next) => (lagging && p[0] === held.hash ? null : next()),
    eth_getTransactionByHash: async (p, next) => (lagging && p[0] === held.hash ? null : next()),
  });
  const second = testContext({ world: { ...world, rpc: read }, wallet, repo: sends, config: testConfig(), clock });
  await assert.rejects(payHolders(second, { cycleId: 9, launch, amount: 700n * 10n ** 18n }), (e) => e.maybeSent === true && /looks dropped/.test(e.message));
  assert.equal((await sends.findSend({ cycleId: 9, leg: 'reward', step: 'transfer' })).status, 'sent');
  clock.advance(61_000);
  lagging = false; // the node has caught up by the confirming resume
  await payHolders(second, { cycleId: 9, launch, amount: 700n * 10n ** 18n });
  const row9 = await sends.findSend({ cycleId: 9, leg: 'reward', step: 'transfer' });
  assert.equal(row9.status, 'mined');
  assert.equal(row9.hash, held.hash);
  assert.equal(transfers().length, 1, 'paid once');
  assert.ok(!world.attempts.some((a) => a.tx.to === A.montra && a.hash !== held.hash && TOKEN.parseTransaction({ data: a.tx.data }).name === 'transfer'), 'never re-signed');
});

test('runStep: held bytes that landed themselves are settled from their receipt, not dropped', async () => {
  const { world, ctx, repo } = await setup();
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ cycleId: 31, leg: 'reward', step: 'distribute', status: 'sent', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [raw]); // our own bytes took nonce 0
  const r = await distributeStep(ctx, 31, { build: async () => { throw new Error('must not build'); } });
  assert.equal(r.hash, hash);
  assert.equal(r.resumed, true);
  assert.equal((await row(repo, 31)).status, 'mined');
});

test('runStep: a nonce count that cannot be read leaves the step unfinished, never dropped', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const rpc = overlayRpc(world.rpc, { eth_getTransactionCount: async (p, next) => { if (p[1] === 'latest') throw new Error('link down'); return next(); } });
  const repo = memorySends();
  const ctx = testContext({ world: { ...world, rpc }, wallet, repo, config: testConfig() });
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ cycleId: 32, leg: 'reward', step: 'distribute', status: 'sent', raw, hash, nonce: 0, dryRun: false });
  await assert.rejects(distributeStep(ctx, 32), (e) => e.maybeSent === true && /link down/.test(e.message));
  assert.equal((await row(repo, 32)).status, 'sent');
  assert.equal(world.attempts.length, 0);
});

test('runStep: a receipt that cannot be re-read after the count leaves the step unfinished, never dropped', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const rpc = overlayRpc(world.rpc, { eth_getTransactionReceipt: async () => { throw new Error('receipt read failed'); } });
  const repo = memorySends();
  const ctx = testContext({ world: { ...world, rpc }, wallet, repo, config: testConfig() });
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ cycleId: 33, leg: 'reward', step: 'distribute', status: 'sent', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [await signedSelf(0)]);
  await assert.rejects(distributeStep(ctx, 33), (e) => e.maybeSent === true && /receipt read failed/.test(e.message));
  assert.equal((await row(repo, 33)).status, 'sent');
});

test('runStep: a dropped row moved nothing, so it is built and sent fresh like a refused one', async () => {
  const { world, ctx, repo } = await setup();
  await repo.recordSend({ cycleId: 34, leg: 'reward', step: 'distribute', status: 'dropped', hash: '0x' + '66'.repeat(32), nonce: 0, dryRun: false });
  const r = await distributeStep(ctx, 34);
  assert.equal(r.resumed, false);
  assert.equal(world.sent.length, 1);
  assert.equal((await row(repo, 34)).status, 'mined');
});
