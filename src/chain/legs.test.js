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

const wallet = new Wallet(TEST_KEY);
async function setup(opts = {}, cfg = {}) {
  const world = montraWorld({ wallet: wallet.address, ...opts });
  const repo = memorySends();
  const ctx = testContext({ world, wallet, repo, config: testConfig(cfg) });
  return { world, repo, ctx, launch: await loadLaunch(ctx) };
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

test('runStep: held bytes whose nonce another transaction took are recorded dropped, then built fresh at a new nonce', async () => {
  const { world, ctx, repo } = await setup();
  const { raw, hash } = await signedRaw(0);
  await repo.recordSend({ cycleId: 30, leg: 'reward', step: 'distribute', status: 'signed', raw, hash, nonce: 0, dryRun: false });
  await world.rpc.call('eth_sendRawTransaction', [await signedSelf(0)]); // lands at nonce 0
  const seen = statuses(repo);
  const r = await distributeStep(ctx, 30);
  assert.equal(seen[0], 'dropped');
  assert.notEqual(r.hash, hash);
  assert.equal(r.resumed, false);
  assert.ok(!world.attempts.some((a) => a.raw === raw), 'the dead bytes are never re-sent');
  const fresh = world.sent.find((s) => s.hash === r.hash);
  assert.equal(fresh.tx.nonce, 1);
  const after = await row(repo, 30);
  assert.equal(after.status, 'mined');
  assert.match(after.note, /dropped/);
  assert.match(after.note, new RegExp(hash));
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
