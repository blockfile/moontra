'use strict';
require('dotenv').config();
const { Wallet, isAddress, getAddress } = require('ethers');

const env = process.env;
const blank = (v) => v === undefined || v === null || String(v).trim() === '';
const num = (v, d) => { if (blank(v)) return d; const n = Number(v); return Number.isFinite(n) ? n : d; };
const bool = (v, d) => (blank(v) ? d : ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase()));
const str = (v, d) => (blank(v) ? d : String(v).trim());
const url = (v, d) => str(v, d).replace(/\/+$/, '');
function address(name, v, d) {
  const s = str(v, d);
  if (s === null) return null;
  if (!isAddress(s)) throw new Error(`${name} is not an address: ${s}`);
  return getAddress(s.toLowerCase());
}

const rewardPct = num(env.REWARD_PCT, 70);
const burnPct = num(env.BURN_PCT, 20);
const gasPct = num(env.GAS_PCT, 10);
for (const [k, v] of [['REWARD_PCT', rewardPct], ['BURN_PCT', burnPct], ['GAS_PCT', gasPct]]) {
  if (!(v >= 0 && v <= 100)) throw new Error(`${k} must be between 0 and 100, got ${v}`);
}
if (rewardPct + burnPct + gasPct > 100) {
  throw new Error(`REWARD_PCT + BURN_PCT + GAS_PCT must not exceed 100, got ${rewardPct + burnPct + gasPct}`);
}
const slippagePct = num(env.SLIPPAGE_PCT, 5);
if (!(slippagePct >= 0 && slippagePct < 100)) throw new Error(`SLIPPAGE_PCT must be in [0, 100), got ${slippagePct}`);

const MODES = ['accumulation', 'token', 'interval'];
const mode = str(env.TRIGGER_MODE, '').toLowerCase();
const explorer = str(env.EXPLORER_TX_BASE, null);
const rpcUrl = url(env.RPC_URL, 'https://rpc.montramarkets.xyz');

const config = {
  port: num(env.PORT, 3000),
  botPort: num(env.BOT_PORT, 3100),
  tokenAddress: address('TOKEN_ADDRESS', env.TOKEN_ADDRESS, null),
  tokenName: str(env.TOKEN_NAME, 'Moontra'),
  tokenSymbol: str(env.TOKEN_SYMBOL, 'MOONTRA'),
  tokenDecimals: num(env.TOKEN_DECIMALS, 18),
  tokenTotalSupply: num(env.TOKEN_TOTAL_SUPPLY, null),
  quoteAddress: address('MONTRA_ADDRESS', env.MONTRA_ADDRESS, '0x063f7cc5339f92a5fd7baf3d22233044fda1f327'),
  quoteSymbol: str(env.QUOTE_SYMBOL, 'MONTRA'),
  quoteDecimals: num(env.QUOTE_DECIMALS, 18),
  registry: address('REGISTRY_ADDRESS', env.REGISTRY_ADDRESS, '0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7'),
  deadAddress: address('DEAD_ADDRESS', env.DEAD_ADDRESS, '0x000000000000000000000000000000000000dEaD'),
  chainId: num(env.CHAIN_ID, 99901),
  rpcUrl,
  sendRpcUrl: url(env.SEND_RPC_URL, rpcUrl),
  montraApi: url(env.MONTRA_API, 'https://api.montramarkets.xyz'),
  dryRun: bool(env.DRY_RUN, true),
  rewardPct,
  burnPct,
  gasPct,
  devPct: +(100 - rewardPct - burnPct - gasPct).toFixed(6),
  slippagePct,
  gasPoolFee: num(env.GAS_POOL_FEE, 3000),
  gasPoolTickSpacing: num(env.GAS_POOL_TICK_SPACING, 60),
  gasCeilingHype: num(env.GAS_CEILING_HYPE, 0),
  gasReserveHype: num(env.GAS_RESERVE_HYPE, 0.01),
  devPayoutAddress: address('DEV_PAYOUT_ADDRESS', env.DEV_PAYOUT_ADDRESS, null),
  triggerMode: MODES.includes(mode) ? mode : 'accumulation',
  pollSchedule: str(env.POLL_SCHEDULE, '* * * * *'),
  triggerSchedule: str(env.TRIGGER_SCHEDULE, '0 * * * *'),
  claimEveryUsd: num(env.CLAIM_EVERY_USD, 25),
  claimEveryTokens: num(env.CLAIM_EVERY_TOKENS, 1000),
  marketTtlMs: num(env.MARKET_TTL_MS, 30000),
  rewardsTtlMs: num(env.REWARDS_TTL_MS, 60000),
  feedTtlMs: num(env.FEED_TTL_MS, 30000),
  explorerTxBase: explorer === null ? null : explorer.replace(/\/+$/, '') + '/',
  corsOrigins: str(env.CORS_ORIGINS, 'http://localhost:5173,http://localhost:3000').split(',').map((s) => s.trim()).filter(Boolean),
  sendPerMin: num(env.SEND_PER_MIN, 9),
  sendGapMs: num(env.SEND_GAP_MS, 3100),
  approvalsPerMin: num(env.APPROVALS_PER_MIN, 4),
  transfersPerMin: num(env.TRANSFERS_PER_MIN, 9),
  receiptPollMs: num(env.RECEIPT_POLL_MS, 750),
  receiptTimeoutMs: num(env.RECEIPT_TIMEOUT_MS, 180000),
  mongoUri: str(env.MONGODB_URI, 'mongodb://127.0.0.1:27017'),
  mongoDb: str(env.MONGODB_DB, 'moontra'),
  apiKey: str(env.API_KEY, null),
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
