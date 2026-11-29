'use strict';
require('dotenv').config();
const { Wallet, isAddress, getAddress } = require('ethers');

const env = process.env;
const blank = (v) => v === undefined || v === null || String(v).trim() === '';
// A setting that is set but cannot be read refuses to start: a typo must never fall back to a
// default (DRY_RUN=ture would otherwise run LIVE). Blank means the default.
function num(name, v, d) {
  if (blank(v)) return d;
  const n = Number(String(v).trim());
  if (!Number.isFinite(n)) throw new Error(`${name} is not a number: "${v}"`);
  return n;
}
const TRUE = ['1', 'true', 'yes', 'on'];
const FALSE = ['0', 'false', 'no', 'off'];
function bool(name, v, d) {
  if (blank(v)) return d;
  const s = String(v).trim().toLowerCase();
  if (TRUE.includes(s)) return true;
  if (FALSE.includes(s)) return false;
  throw new Error(`${name} must be true or false, got "${v}"`);
}
const str = (v, d) => (blank(v) ? d : String(v).trim());
const url = (v, d) => str(v, d).replace(/\/+$/, '');
function address(name, v, d) {
  const s = str(v, d);
  if (s === null) return null;
  if (!isAddress(s)) throw new Error(`${name} is not an address: ${s}`);
  return getAddress(s.toLowerCase());
}

// 50% to holders, 40% buyback and burn, no gas leg; the dev cut is the remaining 10%.
const rewardPct = num('REWARD_PCT', env.REWARD_PCT, 50);
const burnPct = num('BURN_PCT', env.BURN_PCT, 40);
const gasPct = num('GAS_PCT', env.GAS_PCT, 0);
for (const [k, v] of [['REWARD_PCT', rewardPct], ['BURN_PCT', burnPct], ['GAS_PCT', gasPct]]) {
  if (!(v >= 0 && v <= 100)) throw new Error(`${k} must be between 0 and 100, got ${v}`);
}
if (rewardPct + burnPct + gasPct > 100) {
  throw new Error(`REWARD_PCT + BURN_PCT + GAS_PCT must not exceed 100, got ${rewardPct + burnPct + gasPct}`);
}
// Where the index of holders' payouts begins (a block number); blank begins it at the head.
const payoutsFromBlock = num('PAYOUTS_FROM_BLOCK', env.PAYOUTS_FROM_BLOCK, null);
if (payoutsFromBlock !== null && !(Number.isInteger(payoutsFromBlock) && payoutsFromBlock >= 0)) {
  throw new Error(`PAYOUTS_FROM_BLOCK must be a block number, got ${env.PAYOUTS_FROM_BLOCK}`);
}
const payoutsSyncMs = num('PAYOUTS_SYNC_MS', env.PAYOUTS_SYNC_MS, 60_000);
if (!(payoutsSyncMs >= 5_000)) throw new Error(`PAYOUTS_SYNC_MS must be at least 5000, got ${payoutsSyncMs}`);
// Pushing holders' rewards into their wallets: the bot reads what each holder has earned from the
// token's stream and calls the token's pushRewards for every holder of PUSH_MIN_HOLD tokens who is
// owed anything (or at least PUSH_MIN_USD, if set), at most every PUSH_EVERY_MIN minutes (4: 360
// sends a day, so the PUSH_MAX_PER_DAY budget lasts the day) and PUSH_MAX_PER_DAY times in 24 h
// (Montra allows 600 non-trade sends a day; the cycles need the rest), PUSH_BATCH holders a send.
const pushEnabled = bool('PUSH_ENABLED', env.PUSH_ENABLED, true);
const pushEveryMin = num('PUSH_EVERY_MIN', env.PUSH_EVERY_MIN, 4);
if (!(Number.isInteger(pushEveryMin) && pushEveryMin >= 1)) throw new Error(`PUSH_EVERY_MIN must be a whole number of minutes, at least 1, got ${env.PUSH_EVERY_MIN}`);
// 0: every holder owed anything is pushed; above 0, only those owed at least this many USD.
const pushMinUsd = num('PUSH_MIN_USD', env.PUSH_MIN_USD, 0);
if (!(pushMinUsd >= 0)) throw new Error(`PUSH_MIN_USD must be 0 or more, got ${env.PUSH_MIN_USD}`);
const pushMaxPerDay = num('PUSH_MAX_PER_DAY', env.PUSH_MAX_PER_DAY, 400);
if (!(Number.isInteger(pushMaxPerDay) && pushMaxPerDay >= 1 && pushMaxPerDay <= 540)) throw new Error(`PUSH_MAX_PER_DAY must be a whole number from 1 to 540 (Montra allows 600 non-trade sends a day, and the cycles need some), got ${env.PUSH_MAX_PER_DAY}`);
// Only wallets holding at least this many tokens are pushed (the site's MIN_HOLD); 0 pushes any
// holder. The token itself still credits every holder pro rata: a smaller holder claims on Montra.
const pushMinHold = num('PUSH_MIN_HOLD', env.PUSH_MIN_HOLD, 100_000);
if (!(pushMinHold >= 0)) throw new Error(`PUSH_MIN_HOLD must be 0 or more, got ${env.PUSH_MIN_HOLD}`);
// At most 300 a send: Elysium runs a transaction on at most 20,000,000 gas (a simulated push stops
// at 646 wallets, 19.97M gas, on 29 Nov 2026), a holder costs about 36,400 gas (up to about 67,000
// on their first push), and the send's limit is the estimate plus 30%. 300 holders, a third of them
// new, is about 18M gas with that 30%; 500 would be about 24M and refused.
const pushBatch = num('PUSH_BATCH', env.PUSH_BATCH, 300);
if (!(Number.isInteger(pushBatch) && pushBatch >= 1 && pushBatch <= 300)) throw new Error(`PUSH_BATCH must be a whole number from 1 to 300 (a bigger push would pass Elysium's 20M gas a transaction), got ${env.PUSH_BATCH}`);
// Where the holder index begins; blank begins it at the token's launch block from Montra's API.
const holdersFromBlock = num('HOLDERS_FROM_BLOCK', env.HOLDERS_FROM_BLOCK, null);
if (holdersFromBlock !== null && !(Number.isInteger(holdersFromBlock) && holdersFromBlock >= 0)) {
  throw new Error(`HOLDERS_FROM_BLOCK must be a block number, got ${env.HOLDERS_FROM_BLOCK}`);
}
const slippagePct = num('SLIPPAGE_PCT', env.SLIPPAGE_PCT, 5);
if (!(slippagePct >= 0 && slippagePct < 100)) throw new Error(`SLIPPAGE_PCT must be in [0, 100), got ${slippagePct}`);

// The trigger: a cycle fires once the claimable MONTRA is worth CLAIM_EVERY_USD ($20) at MONTRA's
// price, the cycle size the site states, checked every minute. A mode that is set and cannot be
// read refuses, rather than gating on something else.
const MODES = ['accumulation', 'hype', 'token', 'interval'];
const mode = str(env.TRIGGER_MODE, 'accumulation').toLowerCase();
if (!MODES.includes(mode)) throw new Error(`TRIGGER_MODE must be accumulation, hype, token or interval, got "${env.TRIGGER_MODE}"`);
const claimEveryUsd = num('CLAIM_EVERY_USD', env.CLAIM_EVERY_USD, 20);
if (!(claimEveryUsd > 0)) throw new Error(`CLAIM_EVERY_USD must be above 0, got ${env.CLAIM_EVERY_USD}`);
const claimEveryHype = num('CLAIM_EVERY_HYPE', env.CLAIM_EVERY_HYPE, 1);
if (!(claimEveryHype > 0)) throw new Error(`CLAIM_EVERY_HYPE must be above 0, got ${env.CLAIM_EVERY_HYPE}`);
const explorer = str(env.EXPLORER_TX_BASE, null);
const rpcUrl = url(env.RPC_URL, 'https://rpc.montramarkets.xyz');

const config = {
  port: num('PORT', env.PORT, 3000),
  botPort: num('BOT_PORT', env.BOT_PORT, 3100),
  tokenAddress: address('TOKEN_ADDRESS', env.TOKEN_ADDRESS, null),
  tokenName: str(env.TOKEN_NAME, 'Moontra'),
  tokenSymbol: str(env.TOKEN_SYMBOL, 'MOONTRA'),
  tokenDecimals: num('TOKEN_DECIMALS', env.TOKEN_DECIMALS, 18),
  tokenTotalSupply: num('TOKEN_TOTAL_SUPPLY', env.TOKEN_TOTAL_SUPPLY, null),
  quoteAddress: address('MONTRA_ADDRESS', env.MONTRA_ADDRESS, '0x063f7cc5339f92a5fd7baf3d22233044fda1f327'),
  quoteSymbol: str(env.QUOTE_SYMBOL, 'MONTRA'),
  quoteDecimals: num('QUOTE_DECIMALS', env.QUOTE_DECIMALS, 18),
  registry: address('REGISTRY_ADDRESS', env.REGISTRY_ADDRESS, '0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7'),
  deadAddress: address('DEAD_ADDRESS', env.DEAD_ADDRESS, '0x000000000000000000000000000000000000dEaD'),
  chainId: num('CHAIN_ID', env.CHAIN_ID, 99901),
  rpcUrl,
  sendRpcUrl: url(env.SEND_RPC_URL, rpcUrl),
  montraApi: url(env.MONTRA_API, 'https://api.montramarkets.xyz'),
  dryRun: bool('DRY_RUN', env.DRY_RUN, true),
  rewardPct,
  burnPct,
  gasPct,
  devPct: +(100 - rewardPct - burnPct - gasPct).toFixed(6),
  slippagePct,
  gasPoolFee: num('GAS_POOL_FEE', env.GAS_POOL_FEE, 3000),
  gasPoolTickSpacing: num('GAS_POOL_TICK_SPACING', env.GAS_POOL_TICK_SPACING, 60),
  gasCeilingHype: num('GAS_CEILING_HYPE', env.GAS_CEILING_HYPE, 0),
  gasReserveHype: num('GAS_RESERVE_HYPE', env.GAS_RESERVE_HYPE, 0.01),
  devPayoutAddress: address('DEV_PAYOUT_ADDRESS', env.DEV_PAYOUT_ADDRESS, null),
  triggerMode: mode,
  pollSchedule: str(env.POLL_SCHEDULE, '* * * * *'),
  // The same string as POLL_SCHEDULE: one task, and every minute's reading may fire a cycle.
  triggerSchedule: str(env.TRIGGER_SCHEDULE, '* * * * *'),
  claimEveryHype,
  claimEveryUsd,
  claimEveryTokens: num('CLAIM_EVERY_TOKENS', env.CLAIM_EVERY_TOKENS, 1500),
  marketTtlMs: num('MARKET_TTL_MS', env.MARKET_TTL_MS, 30000),
  rewardsTtlMs: num('REWARDS_TTL_MS', env.REWARDS_TTL_MS, 60000),
  feedTtlMs: num('FEED_TTL_MS', env.FEED_TTL_MS, 30000),
  explorerTxBase: explorer === null ? null : explorer.replace(/\/+$/, '') + '/',
  corsOrigins: str(env.CORS_ORIGINS, 'http://localhost:5173,http://localhost:3000').split(',').map((s) => s.trim()).filter(Boolean),
  sendPerMin: num('SEND_PER_MIN', env.SEND_PER_MIN, 9),
  sendGapMs: num('SEND_GAP_MS', env.SEND_GAP_MS, 3100),
  approvalsPerMin: num('APPROVALS_PER_MIN', env.APPROVALS_PER_MIN, 4),
  transfersPerMin: num('TRANSFERS_PER_MIN', env.TRANSFERS_PER_MIN, 9),
  receiptPollMs: num('RECEIPT_POLL_MS', env.RECEIPT_POLL_MS, 750),
  receiptTimeoutMs: num('RECEIPT_TIMEOUT_MS', env.RECEIPT_TIMEOUT_MS, 180000),
  mongoUri: str(env.MONGODB_URI, 'mongodb://127.0.0.1:27017'),
  mongoDb: str(env.MONGODB_DB, 'moontra'),
  apiKey: str(env.API_KEY, null),
  payoutsFromBlock,
  payoutsSyncMs,
  pushEnabled,
  pushEveryMin,
  pushMinUsd,
  pushMaxPerDay,
  pushMinHold,
  pushBatch,
  holdersFromBlock,
};

// The key is resolved on first use, so the public API (which never asks) never reads it.
let resolved = null;
function loadWallet() {
  if (resolved) return resolved;
  const raw = str(env.WALLET_PRIVATE_KEY, null);
  if (!raw) {
    if (!config.dryRun) throw new Error('WALLET_PRIVATE_KEY is required when DRY_RUN=false');
    resolved = { wallet: Wallet.createRandom(), ephemeral: true };
    return resolved;
  }
  try {
    resolved = { wallet: new Wallet(raw.startsWith('0x') ? raw : `0x${raw}`), ephemeral: false };
  } catch (err) {
    throw new Error(`Could not parse WALLET_PRIVATE_KEY: ${err.shortMessage || err.message}`);
  }
  return resolved;
}
Object.defineProperty(config, 'wallet', { enumerable: false, get: () => loadWallet().wallet });
Object.defineProperty(config, 'walletIsEphemeral', { enumerable: false, get: () => loadWallet().ephemeral });

module.exports = config;
