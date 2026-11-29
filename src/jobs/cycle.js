'use strict';
// One reward cycle:
//   pre-checks          the pool still pays this wallet; enough HYPE for gas; something to claim
//   claim               LaunchHook.claim → MONTRA in the wallet (amount from the hook's log)
//     reward  (50%)     MONTRA → the Moontra token, distribute(): streamed to every holder over an hour
//     buyback (40%)     MONTRA → Moontra in its own pool, delivered to 0x…dEaD
//     gas      (0%)     MONTRA → KNTQ → HYPE, kept for the bot's own gas (skipped while GAS_PCT is 0)
//     dev  (remainder)  10%: forwarded to DEV_PAYOUT_ADDRESS, or left in the wallet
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
const { ledgerSignature, movedNothing, settleSend } = require('../chain/steps');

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

  // The send row that moved (or may have moved) money for a leg, if any. A refused, dropped or dry
  // row moved nothing.
  const MONEY_STEP = { reward: 'transfer', buyback: 'swap', gas: 'swap', dev: 'transfer' };
  async function moneyRow(id, name, suffix = '') {
    const row = await repo.findSend({ cycleId: id, leg: name, step: `${MONEY_STEP[name]}${suffix}` });
    return row && !row.dry_run && !movedNothing(row) ? row : null;
  }

  // A leg's live send rows for one attempt: suffix '' is the cycle's own attempt, '#n' a retry.
  async function legRows(id, name, suffix = '') {
    const rows = await repo.getSends({ cycleId: id, leg: name });
    return rows.filter((r) => !r.dry_run && (suffix ? String(r.step).endsWith(suffix) : !String(r.step).includes('#')));
  }

  // A leg threw something that is not "a send may have gone out". The error type is no proof of
  // whether money moved, so the ledger's send rows decide.
  async function failed(id, name, base, err, suffix = '') {
    if (err && err.maybeSent) throw err;
    // Backstop: while any send of this attempt (an approval included) may still be on its way,
    // the leg is not decided: it stays unfinished, so its send is settled, never orphaned.
    const held = (await legRows(id, name, suffix)).find((r) => r.status === 'signed' || r.status === 'sent');
    if (held) {
      err.maybeSent = true;
      if (!err.hash) err.hash = held.hash;
      throw err;
    }
    const row = await moneyRow(id, name, suffix);
    // No row, or a reverted one: nothing moved.
    if (!row || row.status === 'reverted') {
      await repo.addStep({ cycleId: id, name, status: 'failed', detail: { ...base, error: err.message } });
      warn(`cycle ${id}: ${name} failed: ${err.message}`);
      return { status: 'failed', error: err.message };
    }
    if (name === 'reward' && row.status === 'mined') {
      // The holders' share is in the token; the next distribute() streams it.
      await repo.addDistribution({ cycleId: id, token: (await getLaunch()).moontra.token, rewardToken: config.quoteAddress, amountRaw: base.amountRaw, amountUi: base.amount, transferSignature: row.hash, signature: row.hash, receivedRaw: null, parked: true });
      await repo.addStep({ cycleId: id, name, status: 'ok', signature: row.hash, detail: { ...base, transferSignature: row.hash, receivedRaw: null, parked: true, periodFinish: null, distributeError: err.message } });
      warn(`cycle ${id}: reward transferred but distribute failed (${err.message}); parked for the next distribute()`);
      return { status: 'ok' };
    }
    err.maybeSent = true;
    if (!err.hash) err.hash = row.hash;
    throw err;
  }

  async function rewardLeg(id, l, amount, suffix = '') {
    if (amount === 0n) {
      await repo.addStep({ cycleId: id, name: 'reward', status: 'skipped', detail: { reason: 'the reward share of this claim is zero', amountRaw: '0' } });
      return { status: 'skipped' };
    }
    const base = { amount: ui(amount), amountRaw: String(amount) };
    let r;
    try {
      r = await payHolders(chain, { cycleId: id, launch: l, amount, suffix });
    } catch (err) {
      return failed(id, 'reward', base, err, suffix);
    }
    const signature = ledgerSignature(r.distribute);
    const transferSignature = ledgerSignature(r.transfer);
    const receivedRaw = r.received === null ? null : String(r.received);
    await repo.addDistribution({ cycleId: id, token: l.moontra.token, rewardToken: config.quoteAddress, amountRaw: String(amount), amountUi: ui(amount), transferSignature, signature, receivedRaw, parked: r.parked });
    await repo.addStep({ cycleId: id, name: 'reward', status: 'ok', signature, detail: { ...base, transferSignature, receivedRaw, parked: r.parked, periodFinish: r.periodFinish } });
    return { status: 'ok' };
  }

  async function burnLeg(id, l, amount, suffix = '') {
    if (amount === 0n) {
      await repo.addStep({ cycleId: id, name: 'buyback', status: 'skipped', detail: { reason: 'the burn share of this claim is zero', quoteSpent: 0 } });
      return { status: 'skipped' };
    }
    const base = { quoteSpent: ui(amount), quoteSpentRaw: String(amount) };
    let r;
    try {
      r = await buyAndBurn(chain, { cycleId: id, launch: l, amount, suffix });
    } catch (err) {
      return failed(id, 'buyback', base, err, suffix);
    }
    // No Transfer log: a dry run's quote stands in; a live figure we could not source stays null.
    const bought = r.bought !== null ? r.bought : (chain.dryRun ? r.expectedOut : null);
    await repo.addStep({ cycleId: id, name: 'buyback', status: 'ok', signature: ledgerSignature(r.swap), detail: {
      ...base, tokensBought: bought === null ? null : uiToken(bought), boughtRaw: bought === null ? null : String(bought), boughtFromLog: r.bought !== null, bought: true, burned: true,
      expectedOutRaw: String(r.expectedOut), minOutRaw: String(r.minOut), approveSignature: ledgerSignature(r.approve),
    } });
    return { status: 'ok' };
  }

  async function gasLeg(id, l, amount, suffix = '') {
    if (amount === 0n) {
      await repo.addStep({ cycleId: id, name: 'gas', status: 'skipped', detail: { reason: 'the gas share of this claim is zero', quoteSpent: 0 } });
      return { status: 'skipped' };
    }
    const base = { quoteSpent: ui(amount), quoteSpentRaw: String(amount) };
    let r;
    try {
      // A gas send already in the ledger (the swap or an approval) is being settled, never skipped
      // for a ceiling reached since.
      const settling = (await legRows(id, 'gas', suffix)).some((row) => !movedNothing(row));
      r = await sellForGas(chain, { cycleId: id, launch: l, amount, suffix, ignoreCeiling: settling });
    } catch (err) {
      return failed(id, 'gas', base, err, suffix);
    }
    if (r.skipped) {
      await repo.addStep({ cycleId: id, name: 'gas', status: 'skipped', detail: { reason: r.reason, quoteSpent: 0 } });
      return { status: 'skipped' };
    }
    await repo.addStep({ cycleId: id, name: 'gas', status: 'ok', signature: ledgerSignature(r.swap), detail: { ...base, expectedHypeRaw: String(r.expectedOut), minHypeRaw: String(r.minOut) } });
    return { status: 'ok' };
  }

  async function devLeg(id, l, amount, suffix = '') {
    const base = { amount: ui(amount), amountRaw: String(amount) };
    let r;
    try {
      r = await payDev(chain, { cycleId: id, amount, to: config.devPayoutAddress, suffix, resume: Boolean(await moneyRow(id, 'dev', suffix)) });
    } catch (err) {
      return failed(id, 'dev', base, err, suffix);
    }
    if (r.skipped) {
      await repo.addStep({ cycleId: id, name: 'dev', status: 'skipped', detail: { reason: r.reason, amount: ui(amount) } });
      return { status: 'skipped' };
    }
    await repo.addStep({ cycleId: id, name: 'dev', status: 'ok', signature: ledgerSignature(r.result), detail: { ...base, to: r.to ? r.to.toLowerCase() : null } });
    return { status: 'ok' };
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
      error: rewardFailed ? `the holders' share was not paid: ${reward.detail.error}` : null,
      ...extra,
    });
    return repo.getCycleWithSteps(id);
  }

  // The claim has started once its step exists or its live send is on the ledger and not refused,
  // dropped or reverted (those moved nothing; the fees stay claimable). A dry run's claim is only an
  // eth_call, so a dry-run cycle never counts as started. Past that point the fees are out of the
  // pool and the cycle must be resumed, never abandoned.
  async function claimState(id) {
    const c = await repo.getCycleWithSteps(id);
    if (!c || c.dry_run) return { started: false, row: null, hasStep: false };
    const hasStep = c.steps.some((s) => s.name === 'claim');
    const row = await repo.findSend({ cycleId: id, leg: 'claim', step: 'claim' });
    const live = Boolean(row && !row.dry_run && !movedNothing(row) && row.status !== 'reverted');
    return { started: hasStep || live, row, hasStep };
  }
  const claimStarted = async (id) => (await claimState(id)).started;

  // A held cycle is tried again every tick; an error that repeats the cycle's last error step is
  // not recorded again, so a cycle waiting for an operator does not grow a step a minute.
  async function recordError(id, detail) {
    const c = await repo.getCycleWithSteps(id);
    const last = ((c && c.steps) || []).filter((s) => s.name === 'error').pop();
    if (last && last.detail && last.detail.message === detail.message) return;
    await repo.addStep({ cycleId: id, name: 'error', status: 'failed', detail });
  }

  async function run({ resumeId = null } = {}) {
    const id = resumeId ?? (await repo.createCycle({ dryRun: chain.dryRun }));
    try {
      const prior = resumeId ? await repo.getCycleWithSteps(id) : null;
      const done = new Map(((prior && prior.steps) || []).filter((s) => s.name !== 'error').map((s) => [s.name, s]));
      if (!config.tokenAddress) throw new Error('TOKEN_ADDRESS is not set — Moontra has not launched yet');
      const l = await getLaunch();

      if (!(await claimStarted(id))) {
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
        await recordError(id, { message: err.message, unsettled: true, hash: err.hash || null });
        await repo.updateCycle(id, { note: `waiting on a send that may have gone out (${err.hash || 'hash unknown'}); the bot checks it again on every poll tick and at start, and resumes the cycle once it settles` });
        warn(`cycle ${id} unfinished: ${err.message}`);
        return repo.getCycleWithSteps(id);
      }
      await recordError(id, { message: err.message });
      const cs = await claimState(id);
      if (cs.started) {
        const unreadable = !cs.hasStep && cs.row && cs.row.status === 'mined' && /CreatorFeesClaimed/.test(err.message);
        await repo.updateCycle(id, { note: unreadable
          ? `the claim mined but its amount could not be read from the hook's log (${cs.row.hash}); an operator must resolve cycle ${id}`
          : `stopped after the claim: ${err.message}; the bot resumes the cycle on every poll tick and at start` });
        warn(`cycle ${id} unfinished, stopped after the claim: ${err.message}`);
        return repo.getCycleWithSteps(id);
      }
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

  // An unsettled send whose cycle is no longer running (a recovery's send, an orphan) is settled on
  // its own, exactly as a resume would: a receipt, the two-phase drop, or the identical bytes
  // re-sent. Nothing else is recorded: running the same recovery again records its leg. A dry-run
  // process never touches a live send.
  async function settleOrphans() {
    if (chain.dryRun) return [];
    const out = [];
    for (const row of await repo.getOrphanedSends()) {
      const name = `cycle ${row.cycle_id} ${row.leg}/${row.step}`;
      try {
        const r = await settleSend(chain, row);
        out.push({ cycleId: row.cycle_id, leg: row.leg, step: row.step, status: r.dropped ? 'dropped' : 'settled' });
        // A push to holders is whole once it settles; nothing is left to record.
        if (row.cycle_id === 'push') log(`push ${row.hash} ${r.dropped ? 'dropped (its nonce was taken); nothing moved' : 'settled'}`);
        else log(`orphaned send ${name} ${r.dropped ? 'dropped' : 'settled'}; run the same recovery again to record its leg`);
      } catch (err) {
        const now = await repo.findSend({ cycleId: row.cycle_id, leg: row.leg, step: row.step });
        if (now && now.status !== 'signed' && now.status !== 'sent') {
          out.push({ cycleId: row.cycle_id, leg: row.leg, step: row.step, status: now.status });
          log(`orphaned send ${name} is ${now.status}; run the same recovery again to record its leg`);
        } else {
          warn(`orphaned send ${name} not settled yet: ${err.message}`);
        }
      }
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
    if (chain.dryRun) throw new Error('recovery sends real transactions; run it with DRY_RUN=false');
    if (c.status === 'running') throw new Error(`cycle ${id} is unfinished; it resumes on its own`);
    const tries = c.steps.filter((s) => s.name === name);
    if (!tries.length || tries[tries.length - 1].status !== 'failed') throw new Error(`cycle ${id} has no failed ${name} leg to recover`);
    if (!c.split_raw) throw new Error(`cycle ${id} has no recorded split`);
    const split = toBigs(c.split_raw);
    const amount = split[SHARE[name]];
    const suffix = `#${tries.length + 1}`;
    // Nothing else may be on its way from this wallet: a retry signed beside a held send could take
    // that send's nonce. Only this retry's own rows (same cycle, leg and suffix) may be held, so a
    // second call settles a held retry.
    const own = (s) => s.cycle_id === id && s.leg === name && String(s.step).endsWith(suffix);
    const other = (await repo.getUnsettledSends()).find((s) => !own(s));
    if (other) throw new Error(`another send may still be on its way (cycle ${other.cycle_id} ${other.leg}/${other.step}); wait for it to settle`);
    const busy = (await repo.getUnfinishedCycles()).find((u) => u.id !== id);
    if (busy) throw new Error(`another cycle is unfinished (cycle ${busy.id}); wait for it to settle`);
    // A retry whose send is already in the ledger is settled by the leg itself, whatever the wallet holds now.
    if (!(await moneyRow(id, name, suffix))) {
      const held = await tokenBalance(chain, config.quoteAddress);
      if (held < amount) throw new Error(`the wallet holds ${ui(held)} ${config.quoteSymbol}, less than the ${ui(amount)} this leg needs`);
    }
    let r;
    try {
      r = await LEGS[name](id, await getLaunch(), amount, suffix);
    } catch (err) {
      if (err && err.maybeSent) err.message = `the retry's send may have gone out; run the same recovery again to settle it: ${err.message}`;
      throw err;
    }
    return { leg: name, status: r.status, cycle: await finish(id, split, { finished_at: c.finished_at }) };
  }

  return { run, resumeUnfinished, settleOrphans, retryLeg, getLaunch, checkRecipient, lastFeeCheck: () => feeCheck };
}

module.exports = { createCycle };
