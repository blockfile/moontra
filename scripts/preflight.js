'use strict';
// The read-only preflight behind `npm run check`. It reads the chain and Montra's API and
// never touches ctx.sender, so it sends nothing. Each line is one thing that must hold before
// the first live cycle: a mark (✓ fine, ✗ blocks, · information), a label and a sentence.
const { formatEther, formatUnits, parseEther, parseUnits } = require('ethers');
const { loadLaunch, trustProblems, recipientOf, claimableRaw, same } = require('../src/chain/launch');
const { hypeBalance, allowance } = require('../src/chain/balances');
const { quoteExactIn, buyDirection } = require('../src/montra/trade');
const { PERMIT2, gasPath, quoteRoute } = require('../src/montra/universal');
const { callView } = require('../src/montra/call');
const { splitClaim } = require('../src/jobs/split');
const { shouldFire } = require('../src/jobs/scheduler');

const OK = '✓';
const BAD = '✗';
const INFO = '·';
const msg = (err) => (err && (err.shortMessage || err.message)) || String(err);

async function runChecks({ ctx, config, walletAddress = null, fetchQuotePrice, fetchTokenCard }) {
  const lines = [];
  const add = (mark, label, text) => lines.push({ mark, label, text });
  const ui = (raw) => Number(formatUnits(raw, config.quoteDecimals));
  const sym = config.quoteSymbol;

  add(INFO, 'mode', config.dryRun ? 'DRY RUN' : 'LIVE');

  if (!config.tokenAddress) add(BAD, 'token', 'TOKEN_ADDRESS is blank: Moontra has not launched yet');
  else add(OK, 'token', config.tokenAddress);

  let addresses = null;
  try {
    addresses = await ctx.addresses();
    add(OK, 'registry', `${Object.keys(addresses).filter((k) => k !== 'hooks').length} addresses and ${addresses.hooks.length} hook(s) load from ${config.registry}`);
  } catch (err) {
    add(BAD, 'registry', msg(err));
  }

  let launch = null;
  if (config.tokenAddress && addresses) {
    try {
      launch = await loadLaunch(ctx);
      const problems = await trustProblems(ctx, launch);
      if (problems.length) for (const p of problems) add(BAD, 'launch', p);
      else add(OK, 'launch', `pool ${launch.moontra.poolId} is a Montra launch quoted in ${sym}, with a known hook`);
    } catch (err) {
      add(BAD, 'launch', msg(err));
    }
  } else if (config.tokenAddress) {
    add(BAD, 'launch', 'not checked: the registry did not load');
  } else {
    add(BAD, 'launch', 'not checked: no token');
  }

  // recipient
  let recipient = null;
  if (launch) {
    try { recipient = await recipientOf(ctx, launch); } catch (err) { add(BAD, 'recipient', msg(err)); }
  }
  if (recipient) {
    if (!walletAddress) add(INFO, 'recipient', `creator fees go to ${recipient}; no WALLET_PRIVATE_KEY: cannot compare`);
    else if (same(recipient, walletAddress)) add(OK, 'recipient', `creator fees go to this wallet (${recipient})`);
    else add(BAD, 'recipient', `creator fees go to ${recipient}, not this wallet ${walletAddress}: every cycle would refuse`);
  } else if (!launch) {
    add(INFO, 'recipient', 'not checked: no launch');
  }

  // claimable and the trigger verdict
  let claimable = 0n;
  let claimableKnown = false;
  let priceUsd = null;
  let hypeUsd = null;
  let quoteError = null;
  try { ({ priceUsd, hypeUsd } = await fetchQuotePrice()); } catch (err) { quoteError = err; }
  if (launch) {
    try {
      claimable = await claimableRaw(ctx, launch);
      claimableKnown = true;
      const amount = ui(claimable);
      const v = shouldFire({ claimableQuote: amount, priceUsd, hypeUsd, triggerMode: config.triggerMode, claimEveryUsd: config.claimEveryUsd, claimEveryTokens: config.claimEveryTokens, claimEveryHype: config.claimEveryHype, symbol: sym });
      const usd = typeof priceUsd === 'number' && priceUsd > 0 ? ` ($${(amount * priceUsd).toFixed(2)})` : ' (no price)';
      add(INFO, 'claimable', `${amount} ${sym}${usd}; ${config.triggerMode} mode: ${v.fire ? 'would fire' : 'would not fire'} (${v.reason})`);
    } catch (err) {
      add(INFO, 'claimable', `unreadable: ${msg(err)}`);
    }
  } else {
    add(INFO, 'claimable', 'not checked: no launch');
  }

  // gas
  if (!walletAddress) {
    add(INFO, 'gas', 'no WALLET_PRIVATE_KEY: cannot read the wallet');
  } else {
    try {
      const hype = await hypeBalance(ctx, walletAddress);
      const reserve = parseEther(String(config.gasReserveHype));
      if (hype >= reserve) add(OK, 'gas', `${formatEther(hype)} HYPE, at or above the ${config.gasReserveHype} HYPE reserve`);
      else add(BAD, 'gas', `${formatEther(hype)} HYPE, below the ${config.gasReserveHype} HYPE reserve: fund the wallet on Elysium`);
    } catch (err) {
      add(BAD, 'gas', msg(err));
    }
  }

  // approvals
  if (!walletAddress) {
    add(INFO, 'approvals', 'no WALLET_PRIVATE_KEY: cannot read the wallet');
  } else if (!addresses) {
    add(INFO, 'approvals', 'not checked: the registry did not load');
  } else {
    try {
      const montra = config.quoteAddress;
      const toRouter = (await allowance(ctx, montra, addresses.router, walletAddress)) > 0n;
      const toPermit2 = (await allowance(ctx, montra, addresses.permit2, walletAddress)) > 0n;
      const [amt] = await callView(ctx.read, { to: addresses.permit2, iface: PERMIT2, fn: 'allowance', args: [walletAddress, montra, addresses.universalRouter] });
      const viaPermit2 = BigInt(amt) > 0n;
      const parts = [[toRouter, `${sym} to LaunchRouter`], [toPermit2, `${sym} to Permit2`], [viaPermit2, 'Permit2 to Universal Router']];
      const have = parts.filter(([p]) => p).map(([, n]) => n);
      const missing = parts.filter(([p]) => !p).map(([, n]) => n);
      add(missing.length ? INFO : OK, 'approvals', [have.length ? `present: ${have.join(', ')}` : null, missing.length ? `${missing.join(', ')}: sent on the first cycle` : null].filter(Boolean).join('; '));
    } catch (err) {
      add(INFO, 'approvals', `unreadable: ${msg(err)}`);
    }
  }

  // the two swap quotes, on the burn and gas shares of the claimable (or 100 MONTRA if nothing is
  // claimable). A share set to 0% never swaps, so its route cannot block going live.
  const sample = parseUnits('100', config.quoteDecimals);
  const split = claimableKnown && claimable > 0n ? splitClaim(claimable, config) : null;
  const pick = (share) => (split && split[share] > 0n ? split[share] : sample);
  const basis = (share) => (split && split[share] > 0n ? `${ui(split[share])} ${sym}` : `${ui(sample)} ${sym} (nothing claimable)`);

  const swapCheck = async ({ label, pctKey, pct, unused, quote }) => {
    if (!(pct > 0)) return add(INFO, label, `not needed: ${pctKey} is 0, so ${unused}`);
    if (!launch || !addresses) return add(BAD, label, 'not checked: no launch');
    try {
      await quote();
    } catch (err) {
      add(BAD, label, msg(err));
    }
  };

  await swapCheck({
    label: 'burn quote', pctKey: 'BURN_PCT', pct: config.burnPct, unused: 'no cycle buys back',
    quote: async () => {
      const out = await quoteExactIn(ctx.read, addresses.router, { key: launch.moontra.key, zeroForOne: buyDirection(launch.moontra.quoteIsCurrency0), amountIn: pick('burn') });
      if (out > 0n) add(OK, 'burn quote', `${basis('burn')} buys ${formatUnits(out, config.tokenDecimals)} ${config.tokenSymbol}`);
      else add(BAD, 'burn quote', `${basis('burn')} quotes 0 ${config.tokenSymbol}`);
    },
  });
  await swapCheck({
    label: 'gas route', pctKey: 'GAS_PCT', pct: config.gasPct, unused: 'no cycle sells for HYPE; top the wallet up with HYPE by hand',
    quote: async () => {
      const path = gasPath(launch.montraPool, { fee: config.gasPoolFee, tickSpacing: config.gasPoolTickSpacing });
      const out = await quoteRoute(ctx.read, addresses.quoter, { currencyIn: config.quoteAddress, path, amountIn: pick('gas') });
      if (out > 0n) add(OK, 'gas route', `${basis('gas')} sells for ${formatEther(out)} HYPE`);
      else add(BAD, 'gas route', `${basis('gas')} quotes 0 HYPE`);
    },
  });

  // Montra's API
  try {
    if (quoteError) throw quoteError;
    const card = await fetchTokenCard();
    if (!(typeof priceUsd === 'number' && priceUsd > 0)) throw new Error(`${sym} has no USD price in Montra's /api/config`);
    const loaded = Object.values(card || {}).some((v) => v !== null && v !== undefined);
    if (!loaded) throw new Error('Montra has no card for this token yet');
    add(OK, 'montra api', `token card loads (${card.holders ?? 'no'} holders); ${sym} is $${priceUsd}`);
  } catch (err) {
    add(BAD, 'montra api', msg(err));
  }

  return { lines, ok: !lines.some((l) => l.mark === BAD) };
}

const printLines = (lines) => { for (const l of lines) console.log(`${l.mark} ${l.label.padEnd(11)} ${l.text}`); };

module.exports = { runChecks, printLines };
