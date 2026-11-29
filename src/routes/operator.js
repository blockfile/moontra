'use strict';

// The local operator API: status, run now, pause, resume, and leg recovery.
// Mounted by bot.js only, behind the API key, on 127.0.0.1.

const express = require('express');
const { formatUnits } = require('ethers');
const { requireApiKey } = require('../middleware/auth');
const { trustProblems, claimableRaw } = require('../chain/launch');
const { hypeBalance, tokenBalance } = require('../chain/balances');

const LEGS = ['reward', 'burn', 'gas', 'dev'];
const toNum = (raw, decimals) => (raw === null || raw === undefined ? null : Number(formatUnits(raw, decimals)));

function buildStatus({
  config, scheduler = null, feeCheck = null, walletAddress = null, ephemeral = null,
  hype = null, montra = null, claimable = null, priceUsd = null, launch = null, problems = null,
  unfinished = null, unsettled = null, failedLegs = null, lastCycle = null, push = null,
}) {
  const claimableQuote = toNum(claimable, config.quoteDecimals);
  const price = typeof priceUsd === 'number' && Number.isFinite(priceUsd) ? priceUsd : null;
  return {
    dryRun: config.dryRun,
    tokenSymbol: config.tokenSymbol,
    rewardSymbol: config.quoteSymbol,
    feeRecipientOk: feeCheck ? Boolean(feeCheck.ok) : null,
    creatorFeeRecipient: feeCheck ? feeCheck.actual ?? null : null,
    claimableQuote,
    claimableUsd: claimableQuote !== null && price !== null ? claimableQuote * price : null,
    montraPriceUsd: price,
    trigger: {
      mode: config.triggerMode,
      claimEveryHype: config.claimEveryHype,
      claimEveryTokens: config.claimEveryTokens,
      claimEveryUsd: config.claimEveryUsd,
      schedule: config.triggerSchedule,
      pollSchedule: config.pollSchedule,
    },
    split: {
      rewardPct: config.rewardPct,
      burnPct: config.burnPct,
      gasPct: config.gasPct,
      devPct: config.devPct,
      devPayoutAddress: config.devPayoutAddress,
    },
    wallet: {
      address: walletAddress,
      ephemeral,
      hypeBalance: toNum(hype, 18),
      montraBalance: toNum(montra, config.quoteDecimals),
      gasReserveHype: config.gasReserveHype,
      gasCeilingHype: config.gasCeilingHype,
    },
    launch: launch
      ? { token: launch.moontra.token, poolId: launch.moontra.poolId, hook: launch.moontra.hook, trustProblems: problems || [] }
      : null,
    unfinishedCycles: (unfinished || []).map((c) => c.id),
    unsettledSends: (unsettled || []).length,
    lastCycle: lastCycle
      ? { id: lastCycle.id, status: lastCycle.status, note: lastCycle.note ?? null, error: lastCycle.error ?? null, finished_at: lastCycle.finished_at ?? null }
      : null,
    // A leg whose latest attempt failed (repo.getFailedLegs): a recovered leg is not listed.
    failedLegs: (failedLegs || []).map((s) => ({
      cycleId: s.cycle_id,
      leg: s.name,
      error: (s.detail && s.detail.error) || null,
      at: s.created_at,
    })),
    scheduler: scheduler && scheduler.getState ? scheduler.getState() : null,
    // The pusher's settings, its last push and why the last minute did not push.
    push,
  };
}

const attempt = (fn) => Promise.resolve().then(fn).catch(() => null);

function createOperatorRouter({ config, scheduler, cycle, chain, repo, getPriceUsd, pusher = null }) {
  const router = express.Router();
  router.use(requireApiKey);

  router.get('/status', async (req, res, next) => {
    try {
      const wallet = chain.wallet;
      const launch = config.tokenAddress ? await attempt(() => cycle.getLaunch()) : null;
      const [hype, montra, claimable, priceUsd, unfinished, unsettled, failedLegs, lastCycle, problems] = await Promise.all([
        attempt(() => hypeBalance(chain)),
        attempt(() => tokenBalance(chain, config.quoteAddress)),
        launch ? attempt(() => claimableRaw(chain, launch)) : null,
        attempt(() => getPriceUsd()),
        attempt(() => repo.getUnfinishedCycles()),
        attempt(() => repo.getUnsettledSends()),
        attempt(() => repo.getFailedLegs()),
        attempt(() => repo.getLastCycle()),
        launch ? attempt(() => trustProblems(chain, launch)) : null,
      ]);
      res.json(buildStatus({
        config, scheduler, feeCheck: cycle.lastFeeCheck(),
        walletAddress: wallet.address, ephemeral: config.walletIsEphemeral,
        hype, montra, claimable, priceUsd, launch, problems, unfinished, unsettled, failedLegs, lastCycle,
        push: pusher ? pusher.getState() : null,
      }));
    } catch (err) { next(err); }
  });

  router.post('/run', async (req, res, next) => {
    try {
      const r = await scheduler.triggerNow();
      res.status(r && r.skipped ? 409 : 200).json(r);
    } catch (err) { next(err); }
  });

  router.post('/pause', (req, res) => res.json(scheduler.pause()));
  router.post('/resume', (req, res) => res.json(scheduler.resume()));

  // Recovery sends from the wallet, so it runs here, inside the one process that holds the key,
  // and never while a cycle is running.
  router.post('/recover', async (req, res, next) => {
    const { cycle: id, leg, confirm } = req.body || {};
    if (confirm !== true) return res.status(400).json({ error: 'send { "confirm": true } to retry a leg' });
    if (!Number.isInteger(id) || id < 1 || !LEGS.includes(leg)) {
      return res.status(400).json({ error: `need a cycle id and a leg (${LEGS.join(', ')})` });
    }
    try {
      let refused = null;
      const r = await scheduler.exclusive(async () => {
        try { return await cycle.retryLeg(id, leg); } catch (err) { refused = err; return null; }
      });
      if (refused) return res.status(422).json({ error: refused.message });
      return res.status(r && r.skipped ? 409 : 200).json(r);
    } catch (err) { return next(err); }
  });

  return router;
}

module.exports = { buildStatus, createOperatorRouter };
