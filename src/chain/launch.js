'use strict';
const { ZeroAddress, getAddress } = require('ethers');
const { HOOK, LENS, QUOTE_REGISTRY, TOKEN } = require('../montra/abi');
const { callView } = require('../montra/call');
const { isKnownHook } = require('../montra/registry');
const { tokenView } = require('../montra/trade');

const same = (a, b) => Boolean(a && b) && getAddress(a) === getAddress(b);

async function readPool(read, lens, token) {
  const v = await tokenView(read, lens, token); // reverts for anything that is not a Montra launch
  const [poolId] = await callView(read, { to: token, iface: TOKEN, fn: 'poolId' });
  return { token: getAddress(token), poolId: String(poolId).toLowerCase(), key: v.key, hook: v.key.hooks, quote: v.quote, quoteIsCurrency0: v.quoteIsCurrency0 };
}

// Moontra's pool, and MONTRA's own pool (the first hop of the gas route).
async function loadLaunch(ctx) {
  const { config } = ctx;
  if (!config.tokenAddress) throw new Error('TOKEN_ADDRESS is not set — Moontra has not launched yet');
  const { lens } = await ctx.addresses();
  const moontra = await readPool(ctx.read, lens, config.tokenAddress);
  const montraPool = await readPool(ctx.read, lens, config.quoteAddress);
  return { moontra, montraPool };
}

async function listed(ctx, asset) {
  const { quoteRegistry } = await ctx.addresses();
  const [q] = await callView(ctx.read, { to: quoteRegistry, iface: QUOTE_REGISTRY, fn: 'get', args: [asset] });
  return Boolean(q.enabled);
}

// Everything that must hold before the bot claims or trades. Empty means trusted.
async function trustProblems(ctx, launch) {
  const { config } = ctx;
  const problems = [];
  if (!same(launch.moontra.quote, config.quoteAddress)) {
    problems.push(`Moontra's pool is quoted in ${launch.moontra.quote}, not MONTRA (${config.quoteAddress}). Moontra must launch paired with MONTRA.`);
  }
  for (const [label, pool] of [["Moontra's", launch.moontra], ["MONTRA's", launch.montraPool]]) {
    if (!(await isKnownHook(ctx.read, config.registry, pool.hook))) problems.push(`${label} pool hook ${pool.hook} is not a hook Montra's registry names`);
  }
  if (!(await listed(ctx, config.quoteAddress))) problems.push(`MONTRA (${config.quoteAddress}) is not an enabled quote in Montra's QuoteRegistry`);
  if (launch.montraPool.quote !== ZeroAddress && !(await listed(ctx, launch.montraPool.quote))) {
    problems.push(`MONTRA's own quote ${launch.montraPool.quote} is not an enabled quote, so Montra's RPC would refuse the gas route`);
  }
  return problems;
}

async function recipientOf(ctx, launch) {
  const [r] = await callView(ctx.read, { to: launch.moontra.hook, iface: HOOK, fn: 'recipientOf', args: [launch.moontra.poolId] });
  return getAddress(r);
}

// Exactly what claim() would pay now: tab + pending + the seed's unharvested quote (research C1).
async function claimableRaw(ctx, launch) {
  const { lens } = await ctx.addresses();
  const [v] = await callView(ctx.read, { to: lens, iface: LENS, fn: 'creatorClaimable', args: [launch.moontra.hook, launch.moontra.poolId] });
  return BigInt(v);
}

module.exports = { loadLaunch, trustProblems, recipientOf, claimableRaw, readPool, same };
