'use strict';
// One reward cycle:
//   pre-checks          the pool still pays this wallet; enough HYPE for gas; something to claim
//   claim               LaunchHook.claim → MONTRA in the wallet (amount from the hook's log)
//     reward  (70%)     MONTRA → the Moontra token, distribute(): streamed to every holder over an hour
//     buyback (20%)     MONTRA → Moontra in its own pool, delivered to 0x…dEaD
//     gas     (10%)     MONTRA → KNTQ → HYPE, kept for the bot's own gas
//     dev  (remainder)  forwarded to DEV_PAYOUT_ADDRESS, or left in the wallet
// Holders first: their leg never swaps, so a bad price cannot block it. Every leg records a step;
// a failed leg leaves its share in the wallet and the next leg still runs. A send that may have
// gone out stops the cycle unfinished (status 'running'), to be settled and resumed, never failed.
const { formatUnits, parseEther } = require('ethers');
const { splitClaim } = require('./split');
const { loadLaunch, recipientOf, claimableRaw, same } = require('../chain/launch');
const { hypeBalance, tokenBalance } = require('../chain/balances');
const { claim } = require('../chain/claim');
const { payHolders } = require('../chain/reward');
const { buyAndBurn } = require('../chain/burn');
const { sellForGas } = require('../chain/gas');
const { payDev } = require('../chain/devpayout');
const { ledgerSignature } = require('../chain/steps');

const toStrings = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
const toBigs = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, BigInt(v)]));

function createCycle({ config, repo, chain, log = (m) => console.log(`[moontra-bot] ${m}`), warn = (m) => console.warn(`[moontra-bot] ${m}`) }) {
  const ui = (raw) => Number(formatUnits(raw, config.quoteDecimals));
  const uiToken = (raw) => Number(formatUnits(raw, config.tokenDecimals));
  let launch = null;
  let feeCheck = null;

  async function getLaunch() {
    if (!launch) launch = await loadLaunch(chain);
    return launch;
  }

  async function checkRecipient() {
    const actual = await recipientOf(chain, await getLaunch());
    feeCheck = { ok: same(actual, chain.wallet.address), expected: chain.wallet.address, actual, at: new Date().toISOString() };
    return feeCheck;
  }

  async function failed(id, name, base, err) {
    if (err && err.maybeSent) throw err;
    await repo.addStep({ cycleId: id, name, status: 'failed', detail: { ...base, error: err.message } });
    warn(`cycle ${id}: ${name} failed: ${err.message}`);
    return { status: 'failed', error: err.message };
  }

  async function rewardLeg(id, l, amount, suffix = '') {
    if (amount === 0n) {
      await repo.addStep({ cycleId: id, name: 'reward', status: 'skipped', detail: { reason: 'the reward share of this claim is zero', amountRaw: '0' } });
      return { status: 'skipped' };
    }
    const base = { amount: ui(amount), amountRaw: String(amount) };
    try {
      const r = await payHolders(chain, { cycleId: id, launch: l, amount, suffix });
      const signature = ledgerSignature(r.distribute);
      const transferSignature = ledgerSignature(r.transfer);
      const receivedRaw = r.received === null ? null : String(r.received);
      await repo.addDistribution({ cycleId: id, token: l.moontra.token, rewardToken: config.quoteAddress, amountRaw: String(amount), amountUi: ui(amount), transferSignature, signature, receivedRaw, parked: r.parked });
      await repo.addStep({ cycleId: id, name: 'reward', status: 'ok', signature, detail: { ...base, transferSignature, receivedRaw, parked: r.parked, periodFinish: r.periodFinish } });
      return { status: 'ok' };
    } catch (err) {
      return failed(id, 'reward', base, err);
    }
  }

  async function burnLeg(id, l, amount, suffix = '') {
    if (amount === 0n) {
      await repo.addStep({ cycleId: id, name: 'buyback', status: 'skipped', detail: { reason: 'the burn share of this claim is zero', quoteSpent: 0 } });
      return { status: 'skipped' };
    }
    const base = { quoteSpent: ui(amount), quoteSpentRaw: String(amount) };
    try {
      const r = await buyAndBurn(chain, { cycleId: id, launch: l, amount, suffix });
      const bought = r.bought === null ? r.expectedOut : r.bought; // dry run: the quote stands in
      await repo.addStep({ cycleId: id, name: 'buyback', status: 'ok', signature: ledgerSignature(r.swap), detail: {
        ...base, tokensBought: uiToken(bought), boughtRaw: String(bought), boughtFromLog: r.bought !== null, bought: true, burned: true,
        expectedOutRaw: String(r.expectedOut), minOutRaw: String(r.minOut), approveSignature: ledgerSignature(r.approve),
      } });
      return { status: 'ok' };
    } catch (err) {
      return failed(id, 'buyback', base, err);
    }
  }

  async function gasLeg(id, l, amount, suffix = '') {
    if (amount === 0n) {
      await repo.addStep({ cycleId: id, name: 'gas', status: 'skipped', detail: { reason: 'the gas share of this claim is zero', quoteSpent: 0 } });
      return { status: 'skipped' };
    }
    const base = { quoteSpent: ui(amount), quoteSpentRaw: String(amount) };
    try {
      const r = await sellForGas(chain, { cycleId: id, launch: l, amount, suffix });
      if (r.skipped) {
        await repo.addStep({ cycleId: id, name: 'gas', status: 'skipped', detail: { reason: r.reason, quoteSpent: 0 } });
        return { status: 'skipped' };
      }
      await repo.addStep({ cycleId: id, name: 'gas', status: 'ok', signature: ledgerSignature(r.swap), detail: { ...base, expectedHypeRaw: String(r.expectedOut), minHypeRaw: String(r.minOut) } });
      return { status: 'ok' };
    } catch (err) {
      return failed(id, 'gas', base, err);
    }
  }

  async function devLeg(id, l, amount, suffix = '') {
    const base = { amount: ui(amount), amountRaw: String(amount) };
    try {
      const r = await payDev(chain, { cycleId: id, amount, to: config.devPayoutAddress, suffix });
      if (r.skipped) {
        await repo.addStep({ cycleId: id, name: 'dev', status: 'skipped', detail: { reason: r.reason, amount: ui(amount) } });
        return { status: 'skipped' };
      }
      await repo.addStep({ cycleId: id, name: 'dev', status: 'ok', signature: ledgerSignature(r.result), detail: { ...base, to: r.to.toLowerCase() } });
      return { status: 'ok' };
    } catch (err) {
      return failed(id, 'dev', base, err);
    }
  }

  const LEGS = { reward: rewardLeg, buyback: burnLeg, gas: gasLeg, dev: devLeg };
  const SHARE = { reward: 'reward', buyback: 'burn', gas: 'gas', dev: 'dev' };

  // Totals from the last step of each leg, so a recovered leg replaces its failed attempt.
  async function finish(id, split, extra = {}) {
    const c = await repo.getCycleWithSteps(id);
    const last = (n) => c.steps.filter((s) => s.name === n).pop();
    const ok = (n) => Boolean(last(n) && last(n).status === 'ok');
    const reward = last('reward');
    const rewardFailed = Boolean(reward && reward.status === 'failed');
    const failedLegs = Object.keys(LEGS).filter((n) => last(n) && last(n).status === 'failed');
    await repo.finishCycle(id, {
      status: rewardFailed ? 'failed' : 'complete',
      mode: 'reward',
      quote_distributed: ok('reward') ? ui(split.reward) : 0,
      quote_burned: ok('buyback') ? ui(split.burn) : 0,
      tokens_burned: ok('buyback') ? last('buyback').detail.tokensBought : 0,
      quote_gas: ok('gas') ? ui(split.gas) : 0,
      hype_expected: ok('gas') ? Number(formatUnits(BigInt(last('gas').detail.expectedHypeRaw), 18)) : 0,
      note: failedLegs.length ? `failed legs: ${failedLegs.join(', ')} — their shares stay in the wallet (scripts/recover.js)` : 'all legs done',
      ...(rewardFailed ? { error: `the holders' share was not paid: ${reward.detail.error}` } : {}),
      ...extra,
    });
    return repo.getCycleWithSteps(id);
  }

  async function run({ resumeId = null } = {}) {
    const id = resumeId ?? (await repo.createCycle({ dryRun: chain.dryRun }));
    try {
      const prior = resumeId ? await repo.getCycleWithSteps(id) : null;
      const done = new Map(((prior && prior.steps) || []).filter((s) => s.name !== 'error').map((s) => [s.name, s]));
      if (!config.tokenAddress) throw new Error('TOKEN_ADDRESS is not set — Moontra has not launched yet');
      const l = await getLaunch();

      if (!resumeId) {
        const fee = await checkRecipient();
        if (!fee.ok) throw new Error(`Moontra's creator fees go to ${fee.actual}, not this wallet ${fee.expected}; there is nothing this wallet can claim`);
        if (!chain.dryRun) {
          const hype = await hypeBalance(chain);
          if (hype < parseEther(String(config.gasReserveHype))) {
            throw new Error(`the wallet holds ${formatUnits(hype, 18)} HYPE, under GAS_RESERVE_HYPE (${config.gasReserveHype}); top it up — the fees stay claimable until then`);
          }
        }
        if ((await claimableRaw(chain, l)) === 0n) {
          await repo.finishCycle(id, { status: 'skipped', mode: 'reward', quote_claimed: 0, claimed_raw: '0', note: 'nothing claimable' });
          return repo.getCycleWithSteps(id);
        }
      }

      let claimedRaw;
      if (done.has('claim')) {
        claimedRaw = BigInt(done.get('claim').detail.claimedRaw);
      } else {
        const c = await claim(chain, { cycleId: id, launch: l });
        claimedRaw = c.amount;
        await repo.addStep({ cycleId: id, name: 'claim', status: 'ok', signature: ledgerSignature(c), detail: { quoteClaimed: ui(claimedRaw), claimedRaw: String(claimedRaw) } });
      }
      if (claimedRaw === 0n) {
        await repo.finishCycle(id, { status: 'skipped', mode: 'reward', quote_claimed: 0, claimed_raw: '0', note: 'nothing claimed' });
        return repo.getCycleWithSteps(id);
      }
      const split = prior && prior.split_raw ? toBigs(prior.split_raw) : splitClaim(claimedRaw, config);
      await repo.updateCycle(id, { quote_claimed: ui(claimedRaw), claimed_raw: String(claimedRaw), split_raw: toStrings(split) });

      for (const [name, leg] of Object.entries(LEGS)) {
        if (!done.has(name)) await leg(id, l, split[SHARE[name]]);
      }
      const out = await finish(id, split);
      log(`cycle ${id} ${out.status}: claimed ${ui(claimedRaw)} ${config.quoteSymbol}`);
      return out;
    } catch (err) {
      if (err && err.maybeSent) {
        await repo.addStep({ cycleId: id, name: 'error', status: 'failed', detail: { message: err.message, unsettled: true, hash: err.hash || null } });
        await repo.updateCycle(id, { note: `waiting on a send that may have gone out (${err.hash || 'hash unknown'}); the cycle resumes once it settles` });
        warn(`cycle ${id} unfinished: ${err.message}`);
        return repo.getCycleWithSteps(id);
      }
      await repo.addStep({ cycleId: id, name: 'error', status: 'failed', detail: { message: err.message } });
      await repo.finishCycle(id, { status: 'failed', error: err.message });
      warn(`cycle ${id} FAILED: ${err.message}`);
      return repo.getCycleWithSteps(id);
    }
  }

  async function resumeUnfinished() {
    const out = [];
    for (const c of await repo.getUnfinishedCycles()) {
      if (c.dry_run) {
        await repo.finishCycle(c.id, { status: 'failed', error: 'a dry-run cycle interrupted by a restart; nothing was sent' });
        continue;
      }
      // A live cycle is resumed only by a live process: a dry run must never touch live sends
      // (it would hide them from the next live run). It stays unfinished, so new cycles wait.
      if (chain.dryRun) {
        warn(`cycle ${c.id} is a LIVE cycle left unfinished; a dry-run process leaves it alone — restart with DRY_RUN=false to settle it`);
        continue;
      }
      out.push(await run({ resumeId: c.id }));
    }
    return out;
  }

  // Re-run one failed leg of a finished cycle with the share it recorded, under new step names.
  async function retryLeg(id, leg) {
    const name = leg === 'burn' ? 'buyback' : leg;
    if (!LEGS[name]) throw new Error(`unknown leg ${leg}: use reward, burn, gas or dev`);
    const c = await repo.getCycleWithSteps(id);
    if (!c) throw new Error(`no cycle ${id}`);
    if (c.dry_run) throw new Error('a dry-run cycle has nothing to recover');
    if (c.status === 'running') throw new Error(`cycle ${id} is unfinished; it resumes on its own`);
    const tries = c.steps.filter((s) => s.name === name);
    if (!tries.length || tries[tries.length - 1].status !== 'failed') throw new Error(`cycle ${id} has no failed ${name} leg to recover`);
    const split = toBigs(c.split_raw);
    const amount = split[SHARE[name]];
    const held = await tokenBalance(chain, config.quoteAddress);
    if (held < amount) throw new Error(`the wallet holds ${ui(held)} ${config.quoteSymbol}, less than the ${ui(amount)} this leg needs`);
    const r = await LEGS[name](id, await getLaunch(), amount, `#${tries.length + 1}`);
    return { leg: name, status: r.status, cycle: await finish(id, split, { finished_at: c.finished_at }) };
  }

  return { run, resumeUnfinished, retryLeg, getLaunch, checkRecipient, lastFeeCheck: () => feeCheck };
}

module.exports = { createCycle };
