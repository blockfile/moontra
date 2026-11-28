# Moontra rewards bot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A creator-fee rewards bot and stats API for Moontra on Montra (Elysium): each cycle claims the dev wallet's creator fees in MONTRA, sends 70% to the Moontra token for Montra to stream to holders, buys and burns Moontra with 20%, and sells 10% for HYPE gas.

**Architecture:** `artificialneko-api`'s shape (a keyless public API process and a separate bot process sharing MongoDB, a cron scheduler, a per-step cycle ledger, the same public routes), with its pons/Robinhood chain layer replaced by Montra modules, and every transaction sent through `montra-launcher`'s tested Montra transport (copied in, not a dependency).

**Tech Stack:** Node ≥ 20 (CommonJS), ethers 6, express 4, mongodb 6, node-cron 3, cors, dotenv; tests with `node:test` and mongodb-memory-server.

**Spec:** `docs/superpowers/specs/2026-11-28-moontra-rewards-bot-design.md` (read it first; this plan does not repeat its reasons).

**Source repos (read-only, never edit them):**
- `D:\projects\artificialneko-api` — the bot being recreated. Interface map: `D:\projects\moontra\.superpowers\notes\artificialneko-map.md`.
- `D:\projects\montra-launcher\backend` — the Montra transport and test helpers to copy.

## Global Constraints

- Node ≥ 20, CommonJS, `'use strict';` at the top of every source file.
- Dependencies exactly: `cors ^2.8.5`, `dotenv ^16.4.7`, `ethers ^6.17.0`, `express ^4.21.2`, `mongodb ^6.21.0`, `node-cron ^3.0.3`; devDependency `mongodb-memory-server ^10.4.3`. No other dependency.
- `npm test` runs `node --test "src/**/*.test.js" "test/**/*.test.js" "scripts/**/*.test.js"`. Tests never touch the network: fake RPC (`test/helpers/fakeRpc.js`, `fakeChain.js`), fake fetch (`test/helpers/fakeFetch.js`), in-memory Mongo.
- Chain: Elysium, chain id `99901`. RPC `https://rpc.montramarkets.xyz`. Montra API `https://api.montramarkets.xyz`. Registry `0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7`. MONTRA `0x063f7cc5339f92a5fd7baf3d22233044fda1f327`. Dead address `0x000000000000000000000000000000000000dEaD`. These three addresses are the only hard-coded contract addresses; every other address comes from the registry at start.
- Every transaction goes through `createSender` (`src/send/sender.js`): type 2, `maxPriorityFeePerGas: 0n`, an explicit gas limit. Never send through an ethers provider or ethers `Wallet.sendTransaction`.
- `DRY_RUN` defaults to `true`. Nothing in a test broadcasts.
- `WALLET_PRIVATE_KEY` is resolved only through the lazy `config.wallet` getter (Task 2), which only `bot.js` touches (`scripts/check.js` may derive an address from the key, never a sender). `server.js` and everything it requires never do. Only the bot process ever sends: recovery runs inside it (`POST /recover`).
- Split defaults `REWARD_PCT=70`, `BURN_PCT=20`, `GAS_PCT=10`; the dev cut is the remainder. All amounts are BigInt base units (18 decimals for MONTRA and Moontra).
- The claimed amount comes from the claim's `CreatorFeesClaimed` log, never a balance difference.
- A public value that cannot be sourced is `null`, never `0`. Dry-run rows are never served publicly.
- Never disable TLS verification. No indirect, relayed or edge-hiding transfers.
- Commits: one per task (fix rounds add their own), message in the imperative, ending with
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## File structure

```
package.json, .gitignore, .env.example, README.md, DEPLOY.md, ecosystem.config.js
server.js                     public stats API (no key)                         Task 9
bot.js                        scheduler + cycle + operator API (holds the key)  Task 10
scripts/check.js              read-only preflight                               Task 11
scripts/claimable.js          keyless claimable + recipient check               Task 11
src/config.js                 env → frozen config (public and bot)              Task 2
src/rpc/client.js             JSON-RPC client (copied)                          Task 1
src/send/*.js                 sender, scheduler, nonces, receipts, fees, dryrun (copied) Task 1
src/montra/abi.js, abis.json  Montra ABIs (copied)                              Task 1
src/montra/call.js, errors.js, registry.js, trade.js  (copied)                  Task 1
src/montra/universal.js       Universal Router V4_SWAP + V4Quoter + Permit2     Task 6
src/chain/context.js          read rpc, send rpc, sender, wallet, addresses    Task 4
src/chain/launch.js           Moontra + MONTRA pools, trust checks, recipient, claimable Task 4
src/chain/balances.js         HYPE and ERC-20 balances                          Task 4
src/chain/steps.js            one persisted, resumable send                     Task 5
src/chain/claim.js            claim + the claimed amount from its log           Task 5
src/chain/reward.js           transfer to the token + distribute()              Task 5
src/chain/devpayout.js        dev cut transfer                                  Task 5
src/chain/burn.js             LaunchRouter buy → 0x…dEaD                        Task 6
src/chain/gas.js              MONTRA → KNTQ → HYPE through the Universal Router Task 6
src/db/index.js, repository.js  Mongo ledger                                    Task 3
src/jobs/split.js             splitClaim (pure)                                 Task 7
src/jobs/cycle.js             one cycle, resumable                              Task 7
src/jobs/scheduler.js         poll + trigger, gauge                             Task 8
src/services/*.js             Montra API, price, cache, gauge, feeds, next run  Task 8
src/routes/*.js               public + operator routes                          Tasks 9-10
src/middleware/auth.js        x-api-key (copied)                                Task 10
test/helpers/*.js             fakeRpc, ethCall, clock, fakeFetch, fakeChain (copied), mongo, montra fixtures
```

---

### Task 1: Scaffold and the Montra transport

**Files:**
- Create: `package.json`
- Copy (verbatim, with their tests) from `D:\projects\montra-launcher\backend\`:
  - `src/rpc/client.js`, `src/rpc/client.test.js`
  - `src/send/{sender,scheduler,nonces,receipts,fees,dryrun}.js` and each `*.test.js`
  - `src/montra/{abi.js,abis.json,call.js,errors.js,registry.js,trade.js}` and `{abi,call,errors,registry,trade}.test.js`
  - `test/helpers/{fakeRpc,ethCall,clock,fakeFetch,fakeChain}.js`

**Interfaces:**
- Produces (exact, as in montra-launcher):
  - `createRpc({ url, fetchImpl, sleep, maxReadRetries, allowSend, timeoutMs })` → `{ url, call(method, params), batch(requests) }`; `RpcError`; `SEND_METHODS`.
  - `guardSends(rpc, { dryRun })`, `createScheduler({ perMin, gapMs, approvalsPerMin, transfersPerMin, now, sleep })` (kinds `'trade'`, `'approval'`, `'transfer'`), `createReceipts({ rpc, intervalMs, timeoutMs, sleep, now })`, `createNonces({ rpc })`, `feeFields(rpc, chainId)`.
  - `createSender({ rpc, feeRpc, scheduler, receipts, nonces, chainId, dryRun, sleep })` → `{ send({ wallet, tx, kind, priority, persist, reconcile }), resend({ address, raw, hash, nonce, kind, priority, persist, reconcile }) }`. `send` resolves `{ hash, nonce, raw, receipt }` live or `{ dryRun: true, hash, nonce, raw }` in dry run; `persist` is called with `{ status: 'signed'|'sent'|'mined'|'reverted', raw?, hash, nonce, receipt?, dryRun? }`. `SendError` has `action`, `code`, `hash`, `nonce`, `maybeSent`.
  - `src/montra/abi.js`: `REGISTRY, FACTORY, LENS, ROUTER, HOOK, TOKEN, QUOTE_REGISTRY, POOL_MANAGER, SPLITTER, ERC20, ALL_ERRORS, HYPE, HOLDERS`.
  - `src/montra/call.js`: `callView(rpc, { to, iface, fn, args, from, value, blockTag })`, `callMany(rpc, calls, { blockTag })`, `latestBlock(rpc)` → `{ number, timestamp, baseFeePerGas }`, `txFor`.
  - `src/montra/errors.js`: `explainRefusal(err)`, `decodeRevert(data)` → `{ name, args } | null`, `MESSAGES`.
  - `src/montra/registry.js`: `loadAddresses(rpc, registry)` → `{ factory, lens, router, poolManager, quoteRegistry, universalRouter, permit2, quoter, hooks: [] }` (checksummed), `isKnownHook(rpc, registry, hook)`.
  - `src/montra/trade.js`: `tokenView(rpc, lens, token)` → `{ key: { currency0, currency1, fee, tickSpacing, hooks }, quoteIsCurrency0, quote, raw }`, `quoteExactIn(rpc, router, { key, zeroForOne, amountIn })` → bigint, `buildBuy`, `buildApprove({ token, spender, amount = MaxUint256 })`, `buildTransfer({ token, to, amount })`, `buyDirection(quoteIsCurrency0)`, `keyTuple`, `GAS`.

- [ ] **Step 1: Write `package.json`**

```json
{
  "name": "moontra",
  "version": "1.0.0",
  "private": true,
  "description": "Rewards bot and stats API for Moontra on Montra (Elysium): claims the dev wallet's MONTRA creator fees, streams 70% to holders through the token, buys and burns Moontra with 20%, and keeps 10% as HYPE gas.",
  "type": "commonjs",
  "main": "server.js",
  "scripts": {
    "start": "node server.js",
    "dev": "node --watch server.js",
    "bot": "node bot.js",
    "bot:dev": "node --watch bot.js",
    "test": "node --test \"src/**/*.test.js\" \"test/**/*.test.js\" \"scripts/**/*.test.js\"",
    "check": "node scripts/check.js",
    "claimable": "node scripts/claimable.js"
  },
  "engines": { "node": ">=20" },
  "dependencies": {
    "cors": "^2.8.5",
    "dotenv": "^16.4.7",
    "ethers": "^6.17.0",
    "express": "^4.21.2",
    "mongodb": "^6.21.0",
    "node-cron": "^3.0.3"
  },
  "devDependencies": {
    "mongodb-memory-server": "^10.4.3"
  }
}
```

- [ ] **Step 2: Copy the transport and helpers**

```bash
cd /d/projects/moontra
SRC=/d/projects/montra-launcher/backend
mkdir -p src/rpc src/send src/montra test/helpers
cp $SRC/src/rpc/client.js $SRC/src/rpc/client.test.js src/rpc/
for f in sender scheduler nonces receipts fees dryrun; do cp $SRC/src/send/$f.js $SRC/src/send/$f.test.js src/send/; done
cp $SRC/src/montra/abis.json src/montra/
for f in abi call errors registry trade; do cp $SRC/src/montra/$f.js $SRC/src/montra/$f.test.js src/montra/; done
for f in fakeRpc ethCall clock fakeFetch fakeChain; do cp $SRC/test/helpers/$f.js test/helpers/; done
```

- [ ] **Step 3: Install and run the copied tests**

Run: `npm install && npm test`
Expected: every copied test passes (0 failures). If a copied test fails, the copy is wrong — compare with the source file; do not edit the copied modules.

- [ ] **Step 4: Commit**

```bash
git add package.json package-lock.json src test
git commit -m "Bring in montra-launcher's Montra transport and its tests"
```

---

## Conventions every task follows (read once)

- **Amounts.** Chain math is BigInt base units. The ledger stores both: `*_raw` decimal strings
  (exact) and plain numbers in whole tokens (`Number(formatUnits(raw, 18))`, for sums and the
  public API). Public routes serve the numbers.
- **Dry-run signatures.** In dry run the sender still returns a real-looking keccak hash. Anything
  written to the ledger from a dry-run send is stored as `dry_<hash>` (the helper
  `ledgerSignature(result)` in Task 5 does this), so the repository's real-hash filter
  (`^0x[0-9a-fA-F]{64}$`) keeps every dry-run row out of public totals and feeds.
- **The chain is injected.** Chain modules take a `ctx` object (Task 4) instead of requiring a
  provider; the cycle and scheduler are created with factories that take `{ config, repo, chain }`.
  Tests build `ctx` on `test/helpers/fakeChain.js` (live mode) or `fakeRpc` (reads).
- **Ported files.** Where a task says *port from artificialneko-api*, open the source file and its
  entry in `.superpowers/notes/artificialneko-map.md`, keep the behaviour described, apply exactly
  the listed changes, and port its test file the same way. Never edit the source repos.
- **Addresses** in config are checksummed (`getAddress`); compare addresses with
  `getAddress(a) === getAddress(b)`; store them in Mongo lowercased.
- **Logs** are prefixed `[moontra]` (server) and `[moontra-bot]` (bot).

---

### Task 2: Config

**Files:**
- Create: `src/config.js`, `src/config.test.js`, `.env.example`

**Interfaces:**
- Produces `module.exports = config`, a plain object with exactly these keys (env var → default):

| key | env | default | parse |
| --- | --- | --- | --- |
| port | PORT | 3000 | num |
| botPort | BOT_PORT | 3100 | num |
| tokenAddress | TOKEN_ADDRESS | null | address or null |
| tokenName | TOKEN_NAME | 'Moontra' | str |
| tokenSymbol | TOKEN_SYMBOL | 'MOONTRA' | str |
| tokenDecimals | TOKEN_DECIMALS | 18 | num |
| tokenTotalSupply | TOKEN_TOTAL_SUPPLY | null | num or null (whole tokens; stats fallback only) |
| quoteAddress | MONTRA_ADDRESS | `0x063f7cc5339f92a5fd7baf3d22233044fda1f327` | address |
| quoteSymbol | QUOTE_SYMBOL | 'MONTRA' | str |
| quoteDecimals | QUOTE_DECIMALS | 18 | num |
| registry | REGISTRY_ADDRESS | `0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7` | address |
| deadAddress | DEAD_ADDRESS | `0x000000000000000000000000000000000000dEaD` | address |
| chainId | CHAIN_ID | 99901 | num |
| rpcUrl | RPC_URL | 'https://rpc.montramarkets.xyz' | url, trailing `/` stripped |
| sendRpcUrl | SEND_RPC_URL | = rpcUrl | url |
| montraApi | MONTRA_API | 'https://api.montramarkets.xyz' | url, trailing `/` stripped |
| dryRun | DRY_RUN | true | bool |
| rewardPct / burnPct / gasPct | REWARD_PCT / BURN_PCT / GAS_PCT | 70 / 20 / 10 | num in [0,100], sum ≤ 100 else throw |
| devPct | (derived) | `+(100 - r - b - g).toFixed(6)` | |
| slippagePct | SLIPPAGE_PCT | 5 | num in [0,100) else throw |
| gasPoolFee | GAS_POOL_FEE | 3000 | num |
| gasPoolTickSpacing | GAS_POOL_TICK_SPACING | 60 | num |
| gasCeilingHype | GAS_CEILING_HYPE | 0 | num (0 = always swap) |
| gasReserveHype | GAS_RESERVE_HYPE | 0.01 | num |
| devPayoutAddress | DEV_PAYOUT_ADDRESS | null | address or null (invalid throws) |
| triggerMode | TRIGGER_MODE | 'accumulation' | accumulation, token or interval; anything else → 'accumulation' |
| pollSchedule | POLL_SCHEDULE | '* * * * *' | str |
| triggerSchedule | TRIGGER_SCHEDULE | '0 * * * *' | str |
| claimEveryUsd | CLAIM_EVERY_USD | 25 | num |
| claimEveryTokens | CLAIM_EVERY_TOKENS | 1000 | num (MONTRA) |
| marketTtlMs | MARKET_TTL_MS | 30000 | num |
| rewardsTtlMs | REWARDS_TTL_MS | 60000 | num |
| feedTtlMs | FEED_TTL_MS | 30000 | num |
| explorerTxBase | EXPLORER_TX_BASE | null | blank → null; else trailing slashes normalised to exactly one `/` |
| corsOrigins | CORS_ORIGINS | 'http://localhost:5173,http://localhost:3000' | split `,`, trim, drop empty |
| sendPerMin | SEND_PER_MIN | 9 | num (Montra: 10 a minute per account) |
| sendGapMs | SEND_GAP_MS | 3100 | num |
| approvalsPerMin | APPROVALS_PER_MIN | 4 | num (Montra: 5 a minute per account) |
| transfersPerMin | TRANSFERS_PER_MIN | 9 | num |
| receiptPollMs | RECEIPT_POLL_MS | 750 | num |
| receiptTimeoutMs | RECEIPT_TIMEOUT_MS | 180000 | num |
| mongoUri | MONGODB_URI | 'mongodb://127.0.0.1:27017' | str |
| mongoDb | MONGODB_DB | 'moontra' | str |
| apiKey | API_KEY | null | blank → null |

- Plus two **non-enumerable lazy getters**, as in artificialneko-api `src/config.js:362-371`:
  `config.wallet` → an ethers `Wallet` (no provider) and `config.walletIsEphemeral` → boolean.
  Dry run with no `WALLET_PRIVATE_KEY` → `Wallet.createRandom()` (ephemeral). Live with no key →
  throws `WALLET_PRIVATE_KEY is required when DRY_RUN=false`. A bad key throws
  `Could not parse WALLET_PRIVATE_KEY: <reason>`. A key without `0x` gets it added. Only `bot.js`
  and modules only it loads touch these getters; `server.js` never does.

- [ ] **Step 1: Write the failing tests** — `src/config.test.js`. Reload pattern: a `load(env)`
  helper that deletes every owned env var, applies `env`, deletes the require cache entry and
  re-requires.

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const OWNED = ['TOKEN_ADDRESS', 'DRY_RUN', 'WALLET_PRIVATE_KEY', 'REWARD_PCT', 'BURN_PCT', 'GAS_PCT', 'SLIPPAGE_PCT',
  'TRIGGER_MODE', 'DEV_PAYOUT_ADDRESS', 'EXPLORER_TX_BASE', 'CORS_ORIGINS', 'RPC_URL', 'SEND_RPC_URL', 'MONTRA_ADDRESS'];
function load(env = {}) {
  for (const k of OWNED) delete process.env[k];
  Object.assign(process.env, env);
  delete require.cache[require.resolve('./config')];
  return require('./config');
}

test('defaults are the approved design: 70/20/10, dry run, MONTRA, hourly trigger', () => {
  const c = load();
  assert.equal(c.dryRun, true);
  assert.deepEqual([c.rewardPct, c.burnPct, c.gasPct, c.devPct], [70, 20, 10, 0]);
  assert.equal(c.quoteAddress, '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327');
  assert.equal(c.registry, '0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7');
  assert.equal(c.deadAddress, '0x000000000000000000000000000000000000dEaD');
  assert.equal(c.chainId, 99901);
  assert.equal(c.rpcUrl, 'https://rpc.montramarkets.xyz');
  assert.equal(c.sendRpcUrl, c.rpcUrl);
  assert.equal(c.triggerMode, 'accumulation');
  assert.equal(c.triggerSchedule, '0 * * * *');
  assert.equal(c.pollSchedule, '* * * * *');
  assert.equal(c.tokenAddress, null);
  assert.equal(c.explorerTxBase, null);
});

test('the split refuses a leg outside 0..100 and a sum over 100', () => {
  assert.throws(() => load({ REWARD_PCT: '101' }), /REWARD_PCT/);
  assert.throws(() => load({ BURN_PCT: '-1' }), /BURN_PCT/);
  assert.throws(() => load({ REWARD_PCT: '80', BURN_PCT: '20', GAS_PCT: '10' }), /100/);
  assert.equal(load({ REWARD_PCT: '60', BURN_PCT: '20', GAS_PCT: '10' }).devPct, 10);
});

test('slippage must be below 100', () => {
  assert.throws(() => load({ SLIPPAGE_PCT: '100' }), /SLIPPAGE_PCT/);
});

test('an unknown trigger mode falls back to accumulation', () => {
  assert.equal(load({ TRIGGER_MODE: 'Token' }).triggerMode, 'token');
  assert.equal(load({ TRIGGER_MODE: 'weekly' }).triggerMode, 'accumulation');
});

test('addresses are validated and checksummed', () => {
  assert.throws(() => load({ DEV_PAYOUT_ADDRESS: '0x123' }), /DEV_PAYOUT_ADDRESS/);
  assert.throws(() => load({ TOKEN_ADDRESS: 'nope' }), /TOKEN_ADDRESS/);
  assert.equal(load({ TOKEN_ADDRESS: '0x063f7cc5339f92a5fd7baf3d22233044fda1f327' }).tokenAddress,
    '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327');
});

test('explorer base gets exactly one trailing slash; blank is null', () => {
  assert.equal(load({ EXPLORER_TX_BASE: 'https://x.test/tx//' }).explorerTxBase, 'https://x.test/tx/');
  assert.equal(load({ EXPLORER_TX_BASE: '' }).explorerTxBase, null);
});

test('the wallet is a lazy, non-enumerable getter', () => {
  const dry = load({ DRY_RUN: 'true' });
  assert.equal(Object.keys(dry).includes('wallet'), false);
  assert.equal(dry.walletIsEphemeral, true);
  assert.match(dry.wallet.address, /^0x[0-9a-fA-F]{40}$/);
  const live = load({ DRY_RUN: 'false' });
  assert.throws(() => live.wallet, /WALLET_PRIVATE_KEY is required/);
  const keyed = load({ DRY_RUN: 'false', WALLET_PRIVATE_KEY: '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' });
  assert.equal(keyed.walletIsEphemeral, false);
  assert.equal(keyed.wallet.address, '0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
  assert.throws(() => load({ DRY_RUN: 'false', WALLET_PRIVATE_KEY: 'zz' }).wallet, /Could not parse WALLET_PRIVATE_KEY/);
});
```

- [ ] **Step 2: Run it** — `node --test src/config.test.js`. Expected: FAIL (`Cannot find module './config'`).

- [ ] **Step 3: Implement `src/config.js`**

```js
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
```

- [ ] **Step 4: Write `.env.example`** — every key in the table above, grouped (Token, Chain, Split,
  Gas, Trigger, API, Sending, Mongo), each with a one-line comment; `WALLET_PRIVATE_KEY=` blank with
  the comment "the dev wallet: Moontra's creator-fee recipient. bot.js only. chmod 600 .env.";
  `DRY_RUN=true`; `TOKEN_ADDRESS=` blank ("set after the launch"). No key without a comment, no
  key the config does not read.

- [ ] **Step 5: Run** — `npm test`. Expected: all pass.

- [ ] **Step 6: Commit** — `git add src/config.js src/config.test.js .env.example && git commit -m "Read Moontra's settings: the 70/20/10 split, MONTRA, Montra's endpoints"`

---

### Task 3: The Mongo ledger

**Files:**
- Create: `src/db/index.js` (port of artificialneko-api `src/db/index.js`), `src/db/repository.js`,
  `src/db/repository.test.js`, `test/helpers/mongo.js`

**Interfaces:**
- Consumes: `config.mongoUri`, `config.mongoDb`.
- Produces — `src/db/index.js`: `connect(): Promise<Db>`, `getDb(): Db` (throws
  `MongoDB not connected — call connect() first`), `close()`. Indexes created in `connect()`:
  `cycles {id:1}` unique; `steps {id:1}` unique and `{cycle_id:1}`; `distributions {id:-1}` and
  `{reward_token:1, status:1}`; `sends {cycle_id:1, leg:1, step:1}` unique and `{status:1}`.
- Produces — `src/db/repository.js` (all timestamps ISO strings; reads project `_id: 0`):
  - `REAL_TX_HASH = '^0x[0-9a-fA-F]{64}$'` (exported).
  - `createCycle({ dryRun }) → Promise<number>`: inserts `{ id, status:'running', started_at, finished_at:null, dry_run: 0|1, note:null, error:null }`.
  - `updateCycle(id, fields)`: `$set` of whitelisted keys only; does not touch `finished_at`.
  - `finishCycle(id, fields)`: like `updateCycle` plus `finished_at` (now, or `fields.finished_at`).
  - Whitelist for both: `status, mode, note, error, quote_claimed, claimed_raw, split_raw, quote_distributed, quote_burned, tokens_burned, quote_gas, hype_expected`. `undefined` values skipped.
  - `addStep({ cycleId, name, status, signature = null, detail = null })` — as artificialneko-api.
  - `getCycleWithSteps(id)`, `getCycles(limit, offset)`, `getLastCycle()`, `getStats()` — as
    artificialneko-api (`getStats` sums `quote_distributed`; `total_quote_claimed` sums the `claim`
    steps' `detail.quoteClaimed`).
  - `getUnfinishedCycles() → Promise<CycleDoc[]>`: `status: 'running'`, oldest first.
  - `getFailedLegs(limit = 20) → Promise<{cycle_id, name, detail, created_at}[]>`: steps with
    `status:'failed'` and `name` in `reward, buyback, gas, dev`, newest first.
  - `recordSend({ cycleId, leg, step, status, raw, hash, nonce, dryRun, from })`: upsert keyed by
    `{cycle_id, leg, step}`; `$set` of `status, hash, nonce, from, dry_run (0|1), at`, and of `raw`
    only when given (a later `mined` write without `raw` keeps the stored bytes).
  - `findSend({ cycleId, leg, step }) → Promise<SendDoc|null>`.
  - `getUnsettledSends() → Promise<SendDoc[]>`: `status ∈ {signed, sent}`, `dry_run: 0`, `raw`
    present, oldest first.
  - `recordSend` also accepts `status: 'refused'` with an `error` string (a send Montra refused
    outright, so it never went out); store `error` when given.
  - `addDistribution({ cycleId, token, rewardToken, amountRaw, amountUi, transferSignature, signature, receivedRaw = null, parked = null, status = 'ok' }) → Promise<number>`; stores snake_case: `id, cycle_id, token (lowercased), reward_token (lowercased), amount_raw (string), amount_ui, transfer_signature, signature, received_raw, parked, status, created_at`. **Idempotent:** a second call with the same `cycleId` and `signature` returns the existing row's id and writes nothing (a cycle resumed after a crash must not record one distribution twice). Add a test for it.
  - `getDistributionPage(limit, afterId = null) → {rows, nextCursor}`: `status:'ok'`, `signature`
    matches `REAL_TX_HASH`, `id < afterId`, newest first, `limit + 1` fetched to decide `nextCursor`.
  - `getDistributedTotal(rewardToken) → {totalUi:number, sends:number, holders:null}`.
  - `getBurnTotal()`, `getBurnPage(limit, afterId)` — exactly as artificialneko-api (steps named
    `buyback`, `status:'ok'`, `detail.burned: true`, real-hash `signature`; sums
    `detail.tokensBought`, `detail.quoteSpent`).
  - `setDistributionState(patch)`, `getDistributionState()` — as artificialneko-api (`state` doc
    `_id: 'distribution'`).
  - Not ported: `addAirdrop`, `getAirdropPage`, `setPendingBurn`, `getPendingBurn`,
    `getHolderIndex`, `setHolderIndex`, the `airdrops` and `holderindex` collections, `phase`,
    `sweep_*`, `eligible_holders`, `total_holders`.
- Produces — `test/helpers/mongo.js`:

```js
'use strict';
const { MongoMemoryServer } = require('mongodb-memory-server');
// Starts an in-memory mongod and points config at it. Call before requiring anything that
// requires src/config; returns stop().
async function startMongo(dbName) {
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  process.env.MONGODB_DB = dbName;
  return { stop: () => mongod.stop() };
}
module.exports = { startMongo };
```

- [ ] **Step 1: Write the failing tests** — port artificialneko-api `src/db/repository.test.js`
  (drop the airdrop, pending-burn and holder-index cases) and add these cases:

```js
// Setup as in the source test: startMongo('moontra_repo_test') in before(); clear the require
// cache for ../config, ./index, ./repository; db.connect(). after(): db.close(), stop().
test('a send is upserted by cycle, leg and step, and a later write without raw keeps the bytes', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.recordSend({ cycleId: id, leg: 'claim', step: 'claim', status: 'signed', raw: '0xabc', hash: '0x' + '1'.repeat(64), nonce: 7, dryRun: false, from: '0xF' });
  await repo.recordSend({ cycleId: id, leg: 'claim', step: 'claim', status: 'mined', hash: '0x' + '1'.repeat(64), nonce: 7, dryRun: false, from: '0xF' });
  const s = await repo.findSend({ cycleId: id, leg: 'claim', step: 'claim' });
  assert.equal(s.status, 'mined');
  assert.equal(s.raw, '0xabc');
  assert.equal((await repo.getUnsettledSends()).some((x) => x.cycle_id === id), false);
});

test('unsettled sends are live signed/sent sends with bytes; dry-run sends never are', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.recordSend({ cycleId: id, leg: 'reward', step: 'transfer', status: 'sent', raw: '0xdef', hash: '0x' + '2'.repeat(64), nonce: 8, dryRun: false });
  await repo.recordSend({ cycleId: id, leg: 'reward', step: 'distribute', status: 'signed', hash: '0x' + '3'.repeat(64), nonce: 9, dryRun: true });
  const u = (await repo.getUnsettledSends()).filter((s) => s.cycle_id === id);
  assert.deepEqual(u.map((s) => s.step), ['transfer']);
});

test('updateCycle sets whitelisted fields without finishing; unfinished cycles are listed', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.updateCycle(id, { claimed_raw: '5000', split_raw: { reward: '3500' }, bogus: 1 });
  const c = await repo.getCycleWithSteps(id);
  assert.equal(c.claimed_raw, '5000');
  assert.equal(c.finished_at, null);
  assert.equal('bogus' in c, false);
  assert.ok((await repo.getUnfinishedCycles()).some((x) => x.id === id));
  await repo.finishCycle(id, { status: 'complete' });
  assert.ok(!(await repo.getUnfinishedCycles()).some((x) => x.id === id));
});

test('distributions: only ok rows with a real hash are paged and totalled; dry_ hashes never', async () => {
  const id = await repo.createCycle({ dryRun: false });
  const T = '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327';
  await repo.addDistribution({ cycleId: id, token: '0xAA', rewardToken: T, amountRaw: '7000000000000000000', amountUi: 7, transferSignature: '0x' + 'a'.repeat(64), signature: '0x' + 'b'.repeat(64) });
  await repo.addDistribution({ cycleId: id, token: '0xAA', rewardToken: T, amountRaw: '1', amountUi: 1, transferSignature: 'dry_0x1', signature: 'dry_0x2' });
  const page = await repo.getDistributionPage(50);
  assert.equal(page.rows.filter((r) => r.cycle_id === id).length, 1);
  assert.equal(page.rows.find((r) => r.cycle_id === id).amount_ui, 7);
  const total = await repo.getDistributedTotal(T);
  assert.equal(total.holders, null);
  assert.ok(total.totalUi >= 7);
});

test('failed legs lists failed reward, buyback, gas and dev steps only', async () => {
  const id = await repo.createCycle({ dryRun: false });
  await repo.addStep({ cycleId: id, name: 'buyback', status: 'failed', detail: { error: 'slippage' } });
  await repo.addStep({ cycleId: id, name: 'claim', status: 'ok' });
  const f = await repo.getFailedLegs();
  assert.ok(f.some((s) => s.cycle_id === id && s.name === 'buyback'));
  assert.ok(!f.some((s) => s.cycle_id === id && s.name === 'claim'));
});
```

- [ ] **Step 2: Run** — `node --test src/db/repository.test.js`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `src/db/index.js` (port; the index list above) and
  `src/db/repository.js` (port the kept functions with their behaviour; write the new ones to the
  interface above).
- [ ] **Step 4: Run** — `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** — `git add src/db test/helpers/mongo.js && git commit -m "Keep the ledger in Mongo: cycles, steps, distributions and every send"`

---

### Task 4: Chain context, the launch reads, and a fake Montra for tests

**Files:**
- Create: `src/chain/context.js`, `src/chain/launch.js`, `src/chain/balances.js`,
  `src/chain/launch.test.js`, `test/helpers/montra.js`

**Interfaces:**
- Consumes (Task 1): `createRpc`, `guardSends`, `createScheduler`, `createReceipts`, `createNonces`,
  `createSender`, `loadAddresses`, `isKnownHook`, `tokenView`, `callView`, ABIs.
- Produces:
  - `createChainContext({ config, wallet = null, repo = null, fetchImpl, sleep, now = Date.now, read, sendRpc })` →
    `ctx = { config, read, sendRpc, sender, wallet, repo, dryRun, now, addresses(): Promise<Addresses> }`.
    `read`/`sendRpc` override the RPCs built from `config.rpcUrl`/`config.sendRpcUrl` (tests pass
    the fake chain's rpc for both). `addresses()` loads the registry once and caches it.
  - `loadLaunch(ctx) → Promise<{ moontra: Pool, montraPool: Pool }>` where
    `Pool = { token, poolId (lowercase hex), key, hook, quote, quoteIsCurrency0 }`. Throws
    `TOKEN_ADDRESS is not set — Moontra has not launched yet` when `config.tokenAddress` is null.
  - `trustProblems(ctx, launch) → Promise<string[]>` (empty = trusted).
  - `recipientOf(ctx, launch) → Promise<address>`; `claimableRaw(ctx, launch) → Promise<bigint>`;
    `same(a, b) → boolean` (address equality, false if either is empty).
  - `hypeBalance(ctx, address = ctx.wallet.address) → Promise<bigint>`,
    `tokenBalance(ctx, token, owner = ctx.wallet.address) → Promise<bigint>`,
    `allowance(ctx, token, spender, owner = ctx.wallet.address) → Promise<bigint>`.
  - `test/helpers/montra.js`: `A` (addresses), `POOL` (pool ids), `TEST_KEY`, `montraWorld(opts)`,
    `testConfig(over)`, `testContext({ world, config, wallet, repo, clock })`, `memorySends()`.

- [ ] **Step 1: Write `test/helpers/montra.js`** (complete):

```js
'use strict';
// A fake Montra on a fake Elysium, for tests that run the real sender. Built on fakeChain
// (copied from montra-launcher): every contract the bot reads is faked through eth_call, and
// each send that lands gets the logs the real contract would emit, so the legs read their
// amounts from receipts exactly as they do on chain. Nothing reaches the network.
const { Interface, Wallet, ZeroAddress, decodeBytes32String, getAddress, toQuantity } = require('ethers');
const { ALL_ERRORS, HOOK, LENS, QUOTE_REGISTRY, REGISTRY, ROUTER, TOKEN } = require('../../src/montra/abi');
const { RpcError } = require('../../src/rpc/client');
const { createChainContext } = require('../../src/chain/context');
const { fakeChain } = require('./fakeChain');
const { fakeClock } = require('./clock');

const TRANSFER = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const TEST_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

const A = {
  registry: getAddress('0xf1e2fa75422f889e565f3142bdbf60b28dce2aa7'),
  factory: getAddress('0x38d3ef3a06d18fa3286fb5deafe611be725fcd15'),
  lens: getAddress('0xb4c202910c40c3a83f6c55683460790aaec487d4'),
  router: getAddress('0xc6e9a8e1a99023b67067b8a3605403b8d7b3a157'),
  poolManager: getAddress('0xe2e105d3f7209a9da11f83ccf3e7398a753823f1'),
  quoteRegistry: getAddress('0x91756e3174d58482fbe59e1162573a69519c60eb'),
  universalRouter: getAddress('0xa13f7611115752deb2b13813bdde16a5073e4b45'),
  permit2: getAddress('0x000000000022d473030f116ddee9f6b43ac78ba3'),
  quoter: getAddress('0x379f556c5a748bd7cc9baf0f7a344094ac1814f5'),
  hook: getAddress('0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec'),
  montra: getAddress('0x063f7cc5339f92a5fd7baf3d22233044fda1f327'),
  kntq: getAddress('0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0'),
  moontra: getAddress('0x7a11000000000000000000000000000000007a11'),
  dead: getAddress('0x000000000000000000000000000000000000dead'),
};
const POOL = { moontra: '0x' + 'aa'.repeat(32), montra: '0x3e373dfe40db272433dca58527abac38dbd7acb0b6c92090c202a1eac7272a1d' };

function fill(p) {
  if (p.baseType === 'tuple') return p.components.map(fill);
  if (p.baseType === 'array') return [];
  if (p.baseType === 'bool') return false;
  if (p.baseType === 'address') return ZeroAddress;
  if (p.baseType === 'string') return '';
  if (p.type === 'bytes') return '0x';
  if (/^bytes\d+$/.test(p.type)) return '0x' + '00'.repeat(Number(p.type.slice(5)));
  return 0n;
}

function tokenViewFor({ key, quoteIsCurrency0 }) {
  const out = LENS.getFunction('tokenView').outputs[0];
  const view = fill(out);
  const ci = (n) => out.components.findIndex((c) => c.name === n);
  view[ci('key')] = [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks];
  const cfg = out.components[ci('config')];
  const cfgVals = fill(cfg);
  cfgVals[cfg.components.findIndex((c) => c.name === 'quoteIsCurrency0')] = quoteIsCurrency0;
  view[ci('config')] = cfgVals;
  return [view];
}

// A Montra launch pool: the dynamic-fee flag, tick spacing 200, Montra's hook.
function poolOf(token, quote) {
  const [c0, c1] = BigInt(token) < BigInt(quote) ? [token, quote] : [quote, token];
  return {
    key: { currency0: getAddress(c0), currency1: getAddress(c1), fee: 0x800000, tickSpacing: 200, hooks: A.hook },
    quoteIsCurrency0: getAddress(c0) === getAddress(quote),
  };
}

const k = (...xs) => xs.map((x) => getAddress(x)).join(':');
const log = (address, iface, name, args) => {
  const ev = iface.encodeEventLog(name, args);
  return { address, topics: ev.topics, data: ev.data };
};
const revert = (name, args = []) => new RpcError({ code: 3, message: 'execution reverted', data: ALL_ERRORS.encodeErrorResult(name, args) });

// opts: { now, wallet (address), recipient, claimable, moontraQuote, hype, buyOut, routeOut,
//         contracts (extra fakes by address), effects(rec, state) (extra logs), onSend(rec, state) }
function montraWorld(opts = {}) {
  const { now = () => 1_000_000, wallet } = opts;
  const s = {
    recipient: opts.recipient || wallet,
    claimable: opts.claimable ?? 0n,
    hype: opts.hype ?? 10n ** 18n,
    knownHooks: new Set([A.hook]),
    enabledQuotes: new Set([A.montra, A.kntq]),
    balances: new Map(), // k(token, owner) -> bigint
    allowances: new Map(), // k(token, owner, spender) -> bigint
    buyOut: opts.buyOut || ((amountIn) => amountIn * 3n),
    routeOut: opts.routeOut || ((amountIn) => amountIn / 4000n),
    toToken: 0n, // MONTRA sent to the Moontra token since its last distribute()
    distributeParks: false, // true: distribute() keeps the money for later and emits nothing
  };
  const moontraPool = poolOf(A.moontra, opts.moontraQuote || A.montra);
  const montraPool = poolOf(A.montra, A.kntq);
  const names = {
    factory: A.factory, lens: A.lens, router: A.router, poolManager: A.poolManager, quoteRegistry: A.quoteRegistry,
    universalRouter: A.universalRouter, permit2: A.permit2, quoter: A.quoter,
  };
  const bal = (token, owner) => s.balances.get(k(token, owner)) || 0n;
  const move = (token, from, to, amount) => {
    const a = BigInt(amount);
    if (bal(token, from) < a) throw revert('ERC20InsufficientBalance', [from, bal(token, from), a]);
    s.balances.set(k(token, from), bal(token, from) - a);
    s.balances.set(k(token, to), bal(token, to) + a);
  };

  const contracts = {
    [A.registry]: { iface: REGISTRY, fns: {
      get: ([name]) => [names[decodeBytes32String(name)] || ZeroAddress],
      hooks: () => [[...s.knownHooks]],
      isKnownHook: ([h]) => [s.knownHooks.has(getAddress(h))],
    } },
    [A.lens]: { iface: LENS, fns: {
      tokenView: ([t]) => {
        if (getAddress(t) === A.moontra) return tokenViewFor(moontraPool);
        if (getAddress(t) === A.montra) return tokenViewFor(montraPool);
        throw new RpcError({ code: 3, message: 'execution reverted', data: '0x' });
      },
      creatorClaimable: () => [s.claimable],
    } },
    [A.moontra]: { iface: TOKEN, fns: { poolId: () => [POOL.moontra], balanceOf: ([o]) => [bal(A.moontra, o)] } },
    [A.montra]: { iface: TOKEN, fns: {
      poolId: () => [POOL.montra],
      balanceOf: ([o]) => [bal(A.montra, o)],
      allowance: ([o, sp]) => [s.allowances.get(k(A.montra, o, sp)) || 0n],
    } },
    [A.hook]: { iface: HOOK, fns: {
      recipientOf: () => [s.recipient],
      claim: (args, tx) => {
        if (!tx.from || getAddress(tx.from) !== getAddress(s.recipient)) throw revert('NotRecipient');
        return [s.claimable];
      },
    } },
    [A.quoteRegistry]: { iface: QUOTE_REGISTRY, fns: { get: ([a]) => [[s.enabledQuotes.has(getAddress(a)), true, 18, 200, 'Q']] } },
    [A.router]: { iface: ROUTER, fns: { quoteExactIn: ([, , amountIn]) => [s.buyOut(BigInt(amountIn))] } },
    ...(opts.contracts || {}),
  };

  // What each landed send does, and the logs it emits. Montra runs a send once before posting
  // it (docs 2162), so a send that would revert is refused here, before it is taken.
  function effects(rec) {
    const to = getAddress(rec.tx.to);
    const data = rec.tx.data;
    const from = rec.from;
    if (to === A.hook) {
      const { args } = HOOK.parseTransaction({ data });
      if (getAddress(from) !== getAddress(s.recipient)) throw revert('NotRecipient');
      const amount = s.claimable;
      s.claimable = 0n;
      s.balances.set(k(A.montra, args[1]), bal(A.montra, args[1]) + amount);
      return [log(A.hook, HOOK, 'CreatorFeesClaimed', [args[0], args[1], amount]), log(A.montra, TRANSFER, 'Transfer', [A.hook, args[1], amount])];
    }
    if (to === A.montra) {
      const p = TOKEN.parseTransaction({ data });
      if (p.name === 'transfer') {
        move(A.montra, from, p.args[0], p.args[1]);
        if (getAddress(p.args[0]) === A.moontra) s.toToken += BigInt(p.args[1]);
        return [log(A.montra, TRANSFER, 'Transfer', [from, p.args[0], p.args[1]])];
      }
      if (p.name === 'approve') { s.allowances.set(k(A.montra, from, p.args[0]), BigInt(p.args[1])); return []; }
    }
    if (to === A.moontra) {
      const p = TOKEN.parseTransaction({ data });
      if (p.name === 'distribute') {
        const received = s.toToken;
        if (s.distributeParks || received === 0n) return [];
        s.toToken = 0n;
        return [log(A.moontra, TOKEN, 'RewardsDistributed', [received, received, BigInt(Math.floor(now() / 1000) + 3600)])];
      }
    }
    if (to === A.router) {
      const sw = ROUTER.parseTransaction({ data }).args[0];
      if ((s.allowances.get(k(A.montra, from, A.router)) || 0n) < BigInt(sw.amountIn)) throw revert('ERC20InsufficientAllowance', [A.router, 0n, BigInt(sw.amountIn)]);
      const out = s.buyOut(BigInt(sw.amountIn));
      if (out < BigInt(sw.minAmountOut)) throw revert('TooLittleReceived', [out, BigInt(sw.minAmountOut)]);
      move(A.montra, from, A.poolManager, sw.amountIn);
      return [log(A.moontra, TRANSFER, 'Transfer', [A.poolManager, sw.recipient, out])];
    }
    return [];
  }

  const logs = new Map();
  const chain = fakeChain({
    now,
    contracts,
    onSend: (rec) => {
      const out = opts.onSend ? opts.onSend(rec, s) : null;
      logs.set(rec.hash, [...effects(rec), ...(opts.effects ? opts.effects(rec, s) : [])]);
      return out;
    },
    extra: {
      eth_getBalance: ([a]) => toQuantity(wallet && getAddress(a) === getAddress(wallet) ? s.hype : 0n),
      eth_getTransactionReceipt: ([h]) => {
        const r = chain.receipts.get(h);
        return r ? { ...r, logs: logs.get(h) || [] } : null;
      },
    },
  });
  return { ...chain, state: s, setBalance: (token, owner, v) => s.balances.set(k(token, owner), v), moontraPool, montraPool };
}

function testConfig(over = {}) {
  return {
    chainId: 99901, dryRun: false, registry: A.registry, quoteAddress: A.montra, quoteSymbol: 'MONTRA', quoteDecimals: 18,
    tokenAddress: A.moontra, tokenSymbol: 'MOONTRA', tokenDecimals: 18, deadAddress: A.dead,
    rewardPct: 70, burnPct: 20, gasPct: 10, devPct: 0, slippagePct: 5,
    gasPoolFee: 3000, gasPoolTickSpacing: 60, gasCeilingHype: 0, gasReserveHype: 0.01, devPayoutAddress: null,
    sendPerMin: 1000, sendGapMs: 0, approvalsPerMin: 1000, transfersPerMin: 1000, receiptPollMs: 1, receiptTimeoutMs: 5000,
    rpcUrl: 'fake://rpc', sendRpcUrl: 'fake://rpc',
    ...over,
  };
}

// The subset of the repository the chain modules use, in memory.
function memorySends() {
  const rows = new Map();
  const key = ({ cycleId, leg, step }) => `${cycleId}|${leg}|${step}`;
  return {
    rows,
    async findSend(q) { return rows.get(key(q)) || null; },
    async recordSend(r) {
      const prev = rows.get(key(r)) || {};
      rows.set(key(r), { ...prev, cycle_id: r.cycleId, leg: r.leg, step: r.step, status: r.status, hash: r.hash, nonce: r.nonce,
        dry_run: r.dryRun ? 1 : 0, raw: r.raw ?? prev.raw, error: r.error ?? prev.error });
    },
  };
}

function testContext({ world, config = testConfig(), wallet = new Wallet(TEST_KEY), repo = memorySends(), clock = fakeClock() } = {}) {
  return createChainContext({ config, wallet, repo, read: world.rpc, sendRpc: world.rpc, sleep: clock.sleep, now: clock.now });
}

module.exports = { A, POOL, TEST_KEY, TRANSFER, montraWorld, testConfig, testContext, memorySends, poolOf };
```

- [ ] **Step 2: Write the failing tests** — `src/chain/launch.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { A, POOL, TEST_KEY, montraWorld, testConfig, testContext } = require('../../test/helpers/montra');
const { loadLaunch, trustProblems, recipientOf, claimableRaw } = require('./launch');
const { hypeBalance, tokenBalance } = require('./balances');

const wallet = new Wallet(TEST_KEY);

test('loadLaunch reads Moontra\'s pool and MONTRA\'s own pool', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const ctx = testContext({ world, wallet });
  const l = await loadLaunch(ctx);
  assert.equal(l.moontra.token, A.moontra);
  assert.equal(l.moontra.poolId, POOL.moontra);
  assert.equal(l.moontra.quote, A.montra);
  assert.equal(l.moontra.quoteIsCurrency0, true); // 0x063f… sorts before 0x7a11…
  assert.equal(l.moontra.hook, A.hook);
  assert.equal(l.montraPool.quote, A.kntq);
  assert.equal(l.montraPool.key.fee, 0x800000);
});

test('loadLaunch refuses without TOKEN_ADDRESS', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const ctx = testContext({ world, wallet, config: testConfig({ tokenAddress: null }) });
  await assert.rejects(loadLaunch(ctx), /TOKEN_ADDRESS is not set/);
});

test('a well-formed launch has no trust problems', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const ctx = testContext({ world, wallet });
  assert.deepEqual(await trustProblems(ctx, await loadLaunch(ctx)), []);
});

test('trust problems: a pool not quoted in MONTRA, an unknown hook, MONTRA delisted', async () => {
  const wrongQuote = montraWorld({ wallet: wallet.address, moontraQuote: A.kntq });
  let ctx = testContext({ world: wrongQuote, wallet });
  assert.match((await trustProblems(ctx, await loadLaunch(ctx))).join('\n'), /not MONTRA/);

  const world = montraWorld({ wallet: wallet.address });
  ctx = testContext({ world, wallet });
  const l = await loadLaunch(ctx);
  world.state.knownHooks.clear();
  world.state.enabledQuotes.delete(A.montra);
  const problems = (await trustProblems(ctx, l)).join('\n');
  assert.match(problems, /hook .* is not a hook Montra's registry names/);
  assert.match(problems, /not an enabled quote/);
});

test('recipient and claimable are read from the hook and the lens', async () => {
  const world = montraWorld({ wallet: wallet.address, claimable: 1234n });
  const ctx = testContext({ world, wallet });
  const l = await loadLaunch(ctx);
  assert.equal(await recipientOf(ctx, l), wallet.address);
  assert.equal(await claimableRaw(ctx, l), 1234n);
});

test('balances: HYPE from eth_getBalance, MONTRA from balanceOf', async () => {
  const world = montraWorld({ wallet: wallet.address, hype: 5n });
  world.setBalance(A.montra, wallet.address, 9n);
  const ctx = testContext({ world, wallet });
  assert.equal(await hypeBalance(ctx), 5n);
  assert.equal(await tokenBalance(ctx, A.montra), 9n);
});

test('the registry is read once per context', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const ctx = testContext({ world, wallet });
  await ctx.addresses();
  const before = world.rpc.calls.length;
  await ctx.addresses();
  assert.equal(world.rpc.calls.length, before);
});
```

- [ ] **Step 3: Run** — `node --test src/chain/launch.test.js`. Expected: FAIL (modules missing).

- [ ] **Step 4: Implement**

`src/chain/context.js`:

```js
'use strict';
const { createRpc } = require('../rpc/client');
const { guardSends } = require('../send/dryrun');
const { createScheduler } = require('../send/scheduler');
const { createReceipts } = require('../send/receipts');
const { createNonces } = require('../send/nonces');
const { createSender } = require('../send/sender');
const { loadAddresses } = require('../montra/registry');

// Everything a chain module needs, built once per process. The public API never builds one:
// it reads the ledger only. `repo` persists each send's bytes so a restart can settle them.
function createChainContext({ config, wallet = null, repo = null, fetchImpl = globalThis.fetch, sleep, now = Date.now, read, sendRpc }) {
  const readRpc = read || createRpc({ url: config.rpcUrl, fetchImpl, sleep, allowSend: false });
  const sendBase = sendRpc || createRpc({ url: config.sendRpcUrl, fetchImpl, sleep });
  const guarded = guardSends(sendBase, { dryRun: config.dryRun });
  const scheduler = createScheduler({ perMin: config.sendPerMin, gapMs: config.sendGapMs, approvalsPerMin: config.approvalsPerMin, transfersPerMin: config.transfersPerMin, now, sleep });
  const receipts = createReceipts({ rpc: readRpc, intervalMs: config.receiptPollMs, timeoutMs: config.receiptTimeoutMs, sleep, now });
  const nonces = createNonces({ rpc: guarded });
  const sender = createSender({ rpc: guarded, feeRpc: readRpc, scheduler, receipts, nonces, chainId: config.chainId, dryRun: config.dryRun, sleep });
  let cached = null;
  return {
    config,
    read: readRpc,
    sendRpc: guarded,
    sender,
    wallet,
    repo,
    dryRun: Boolean(config.dryRun),
    now,
    async addresses() {
      if (!cached) cached = await loadAddresses(readRpc, config.registry);
      return cached;
    },
  };
}

module.exports = { createChainContext };
```

`src/chain/launch.js`:

```js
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
```

`src/chain/balances.js`:

```js
'use strict';
const { ERC20 } = require('../montra/abi');
const { callView } = require('../montra/call');

async function hypeBalance(ctx, address = ctx.wallet.address) {
  return BigInt(await ctx.read.call('eth_getBalance', [address, 'latest']));
}
async function tokenBalance(ctx, token, owner = ctx.wallet.address) {
  const [b] = await callView(ctx.read, { to: token, iface: ERC20, fn: 'balanceOf', args: [owner] });
  return BigInt(b);
}
async function allowance(ctx, token, spender, owner = ctx.wallet.address) {
  const [a] = await callView(ctx.read, { to: token, iface: ERC20, fn: 'allowance', args: [owner, spender] });
  return BigInt(a);
}

module.exports = { hypeBalance, tokenBalance, allowance };
```

- [ ] **Step 5: Run** — `npm test`. Expected: all pass.
- [ ] **Step 6: Commit** — `git add src/chain test/helpers/montra.js && git commit -m "Read Moontra's and MONTRA's pools from Montra, with the checks that make them trusted"`

---

### Task 5: One resumable send, and the claim, reward and dev legs

**Files:**
- Create: `src/chain/steps.js`, `src/chain/claim.js`, `src/chain/reward.js`, `src/chain/devpayout.js`,
  `src/chain/legs.test.js`

**Interfaces:**
- Consumes: `ctx` (Task 4), `memorySends`/`montraWorld`/`testContext` (Task 4), `buildTransfer`
  (Task 1), `HOOK`, `TOKEN` ABIs, `decodeRevert` (Task 1).
- Produces:
  - `src/chain/steps.js`: `runStep(ctx, { cycleId, leg, step, kind, cap, build })` →
    `Promise<null | { hash, receipt|null, dryRun:boolean, resumed:boolean }>`; `build()` returns
    `{ to, data, value }` or `null` (nothing to send). `ledgerSignature(result)` →
    `null | 'dry_<hash>' | '<hash>'`. `findLogs(receipt, { address, iface, event })` → parsed logs.
    `LegError`.
  - `src/chain/claim.js`: `claim(ctx, { cycleId, launch, step = 'claim' })` →
    `{ amount: bigint, hash, dryRun, resumed }`; `claimedAmount(receipt, { hook, poolId, to })` → bigint.
  - `src/chain/reward.js`: `payHolders(ctx, { cycleId, launch, amount, suffix = '' })` →
    `{ amount, transfer: StepResult, distribute: StepResult, received: bigint|null, streaming: bigint|null, periodFinish: number|null, parked: boolean|null }`.
  - `src/chain/devpayout.js`: `payDev(ctx, { cycleId, amount, to, suffix = '' })` →
    `{ skipped: true, reason } | { skipped: false, amount, to, result: StepResult }`.
  - `suffix` (e.g. `'#2'`) is appended to every step name, so a recovery (Task 11) never collides
    with the original attempt's sends.

**How `runStep` resumes** (the one rule everything else relies on): the send for
`{cycleId, leg, step}` is looked up first.
- `mined` → nothing is sent; the receipt is re-read by hash and returned (`resumed: true`).
- `reverted` → throws `LegError('<leg>/<step> was mined but reverted (<hash>)')`.
- `signed` or `sent` with `raw`, live → `ctx.sender.resend` with those exact bytes (never re-signed).
- `refused`, a dry-run record, or nothing → built and sent fresh.
A send that throws a `SendError` without `maybeSent` is recorded `refused` (with the message) and
the error rethrown. One with `maybeSent` is rethrown untouched: the cycle must stay unfinished.

- [ ] **Step 1: Write the failing tests** — `src/chain/legs.test.js`:

```js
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
```

- [ ] **Step 2: Run** — `node --test src/chain/legs.test.js`. Expected: FAIL (modules missing).

- [ ] **Step 3: Implement**

`src/chain/steps.js`:

```js
'use strict';
const { getAddress, toQuantity } = require('ethers');
const { decodeRevert } = require('../montra/errors');

class LegError extends Error {
  constructor(message) { super(message); this.name = 'LegError'; }
}

// The ledger's name for a send: a dry run's hash is prefixed so that no public total or feed,
// which count only real 0x… hashes, can ever include it.
function ledgerSignature(r) {
  if (!r || !r.hash) return null;
  return r.dryRun ? `dry_${r.hash}` : r.hash;
}

// A live send's gas limit is the node's estimate plus 30% (docs 913). A dry run broadcasts
// nothing, and a later leg's estimate would revert for want of the funds a claim would have
// brought, so the cap stands in.
async function gasLimitFor(ctx, tx, cap) {
  if (ctx.dryRun) return cap;
  try {
    const est = BigInt(await ctx.read.call('eth_estimateGas', [{ from: ctx.wallet.address, to: tx.to, data: tx.data, value: toQuantity(tx.value || 0n) }]));
    return (est * 13n) / 10n;
  } catch (err) {
    const revert = decodeRevert(err && err.data);
    throw new LegError(`the node says this send would fail${revert ? `: ${revert.name}` : `: ${err.message}`}`);
  }
}

async function receiptOf(ctx, hash) {
  const r = await ctx.read.call('eth_getTransactionReceipt', [hash]);
  if (!r) throw new LegError(`no receipt for ${hash}`);
  return r;
}

function findLogs(receipt, { address, iface, event }) {
  const topic = iface.getEvent(event).topicHash;
  return ((receipt && receipt.logs) || [])
    .filter((l) => getAddress(l.address) === getAddress(address) && l.topics && l.topics[0] === topic)
    .map((l) => iface.parseLog({ topics: l.topics, data: l.data }));
}

async function runStep(ctx, { cycleId, leg, step, kind = 'trade', cap, build }) {
  const key = { cycleId, leg, step };
  const persist = (p) => ctx.repo.recordSend({ ...key, status: p.status, raw: p.raw, hash: p.hash, nonce: p.nonce, dryRun: Boolean(p.dryRun), from: ctx.wallet.address });
  const prior = await ctx.repo.findSend(key);
  if (prior && !prior.dry_run && !ctx.dryRun) {
    if (prior.status === 'mined') return { hash: prior.hash, receipt: await receiptOf(ctx, prior.hash), dryRun: false, resumed: true };
    if (prior.status === 'reverted') throw new LegError(`${leg}/${step} was mined but reverted (${prior.hash})`);
    if ((prior.status === 'signed' || prior.status === 'sent') && prior.raw) {
      const r = await ctx.sender.resend({ address: ctx.wallet.address, raw: prior.raw, hash: prior.hash, nonce: prior.nonce, kind, persist });
      return { hash: r.hash, receipt: r.receipt || null, dryRun: false, resumed: true };
    }
  }
  const body = await build();
  if (!body) return null;
  const gasLimit = await gasLimitFor(ctx, body, cap);
  try {
    const r = await ctx.sender.send({ wallet: ctx.wallet, tx: { ...body, gasLimit }, kind, persist });
    return { hash: r.hash, receipt: r.receipt || null, dryRun: Boolean(r.dryRun), resumed: false };
  } catch (err) {
    if (!err.maybeSent) await ctx.repo.recordSend({ ...key, status: 'refused', hash: err.hash || null, dryRun: ctx.dryRun, error: err.message, from: ctx.wallet.address });
    throw err;
  }
}

module.exports = { runStep, ledgerSignature, findLogs, gasLimitFor, LegError };
```

`src/chain/claim.js`:

```js
'use strict';
const { getAddress } = require('ethers');
const { HOOK } = require('../montra/abi');
const { callView } = require('../montra/call');
const { runStep, findLogs, LegError } = require('./steps');

// The claimed amount, from the hook's own CreatorFeesClaimed(poolId, to, amount). Never a balance
// difference: MONTRA the wallet already holds must not be split.
function claimedAmount(receipt, { hook, poolId, to }) {
  const logs = findLogs(receipt, { address: hook, iface: HOOK, event: 'CreatorFeesClaimed' })
    .filter((l) => String(l.args.poolId).toLowerCase() === poolId && getAddress(l.args.to) === getAddress(to));
  if (!logs.length) throw new LegError('the claim was mined but the hook emitted no CreatorFeesClaimed for this pool and wallet');
  return logs.reduce((s, l) => s + BigInt(l.args.amount), 0n);
}

async function claim(ctx, { cycleId, launch, step = 'claim' }) {
  const { hook, poolId } = launch.moontra;
  const to = ctx.wallet.address;
  const data = HOOK.encodeFunctionData('claim', [poolId, to]);
  if (ctx.dryRun) {
    const [amount] = await callView(ctx.read, { to: hook, iface: HOOK, fn: 'claim', args: [poolId, to], from: to });
    const r = await runStep(ctx, { cycleId, leg: 'claim', step, kind: 'trade', cap: 300000n, build: async () => ({ to: hook, data, value: 0n }) });
    return { amount: BigInt(amount), hash: r.hash, dryRun: true, resumed: false };
  }
  const r = await runStep(ctx, { cycleId, leg: 'claim', step, kind: 'trade', cap: 300000n, build: async () => ({ to: hook, data, value: 0n }) });
  return { amount: claimedAmount(r.receipt, { hook, poolId, to }), hash: r.hash, dryRun: false, resumed: r.resumed };
}

module.exports = { claim, claimedAmount };
```

`src/chain/reward.js`:

```js
'use strict';
const { TOKEN } = require('../montra/abi');
const { buildTransfer } = require('../montra/trade');
const { runStep, findLogs } = require('./steps');

// The holders' share: MONTRA to the Moontra token, then distribute(), which streams it to every
// holder over 3,600 s (docs 1463). Money under 1% of what is still streaming is parked by Montra
// for a later distribution: the transfer happened, and the row says so.
async function payHolders(ctx, { cycleId, launch, amount, suffix = '' }) {
  const token = launch.moontra.token;
  const transfer = await runStep(ctx, {
    cycleId, leg: 'reward', step: `transfer${suffix}`, kind: 'transfer', cap: 200000n,
    build: async () => buildTransfer({ token: ctx.config.quoteAddress, to: token, amount }),
  });
  const distribute = await runStep(ctx, {
    cycleId, leg: 'reward', step: `distribute${suffix}`, kind: 'trade', cap: 400000n,
    build: async () => ({ to: token, data: TOKEN.encodeFunctionData('distribute'), value: 0n }),
  });
  let received = null; let streaming = null; let periodFinish = null; let parked = null;
  if (distribute.receipt) {
    const [ev] = findLogs(distribute.receipt, { address: token, iface: TOKEN, event: 'RewardsDistributed' });
    if (ev && BigInt(ev.args.received) > 0n) {
      received = BigInt(ev.args.received);
      streaming = BigInt(ev.args.streaming);
      periodFinish = Number(ev.args.periodFinish);
      parked = false;
    } else {
      parked = true;
    }
  }
  return { amount, transfer, distribute, received, streaming, periodFinish, parked };
}

module.exports = { payHolders };
```

`src/chain/devpayout.js`:

```js
'use strict';
const { buildTransfer } = require('../montra/trade');
const { runStep } = require('./steps');

// The dev cut is forwarded as MONTRA, as it is. Blank DEV_PAYOUT_ADDRESS: it stays in the wallet.
async function payDev(ctx, { cycleId, amount, to, suffix = '' }) {
  if (!to) return { skipped: true, reason: 'DEV_PAYOUT_ADDRESS not set — the dev cut stays in the wallet' };
  if (!(amount > 0n)) return { skipped: true, reason: 'the dev cut of this claim is zero' };
  const result = await runStep(ctx, {
    cycleId, leg: 'dev', step: `transfer${suffix}`, kind: 'transfer', cap: 200000n,
    build: async () => buildTransfer({ token: ctx.config.quoteAddress, to, amount }),
  });
  return { skipped: false, amount, to, result };
}

module.exports = { payDev };
```

- [ ] **Step 4: Run** — `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** — `git add src/chain && git commit -m "Claim, pay holders through the token and forward the dev cut, each send resumable"`

---

### Task 6: The burn and gas legs, and the Universal Router route

**Files:**
- Create: `src/montra/universal.js`, `src/montra/universal.test.js`, `src/chain/burn.js`,
  `src/chain/gas.js`, `src/chain/swaps.test.js`
- Modify: `test/helpers/montra.js` — every `montraWorld` gains a V4Quoter and a Permit2 (Step 1)

**Interfaces:**
- Consumes: `runStep`, `findLogs` (Task 5); `allowance`, `hypeBalance` (Task 4); `quoteExactIn`,
  `buildBuy`, `buildApprove`, `buyDirection` (Task 1); `latestBlock`, `callView` (Task 1).
- Produces:
  - `src/montra/universal.js`: `UNIVERSAL_ROUTER`, `QUOTER`, `PERMIT2` (ethers `Interface`s),
    `MAX_UINT160`, `encodeExactIn({ currencyIn, path, amountIn, minOut, currencyOut })` → the
    `V4_SWAP` input bytes, `buildExecute({ universalRouter, swapInput, deadline })` →
    `{ to, data, value: 0n }`, `quoteRoute(rpc, quoter, { currencyIn, path, amountIn })` → bigint,
    `gasPath(montraPool, { fee, tickSpacing })` → `PathKey[]`.
  - `src/chain/burn.js`: `buyAndBurn(ctx, { cycleId, launch, amount, suffix = '' })` →
    `{ amountIn, expectedOut, minOut, bought: bigint|null, swap: StepResult, approve: StepResult|null }`.
  - `src/chain/gas.js`: `sellForGas(ctx, { cycleId, launch, amount, suffix = '' })` →
    `{ skipped: true, reason, hype } | { skipped: false, amountIn, expectedOut, minOut, swap, approvals: { erc20, permit2 } }`.
- Slippage: `slippageBps = Math.round(ctx.config.slippagePct * 100)`;
  `minOut = expectedOut * BigInt(10000 - slippageBps) / 10000n`.
- Deadlines: the latest block's timestamp + 300 s.

The encoding is Montra's deployed router's (docs 623-660, 744-758): `execute(bytes commands,
bytes[] inputs, uint256 deadline)` with `commands = 0x10` (`V4_SWAP`) and one input,
`abi.encode(bytes actions, bytes[] params)` with `actions = 0x070c0f` (`SWAP_EXACT_IN`,
`SETTLE_ALL`, `TAKE_ALL`) and params:
1. `abi.encode((address currencyIn, (address intermediateCurrency, uint24 fee, int24 tickSpacing, address hooks, bytes hookData)[] path, uint256[] minHopPriceX36, uint128 amountIn, uint128 amountOutMinimum))` with `minHopPriceX36 = []`;
2. `abi.encode(address currencyIn, uint256 amountIn)` (`SETTLE_ALL`: pays up to this);
3. `abi.encode(address currencyOut, uint256 minOut)` (`TAKE_ALL`: delivers at least this, to the caller).
The V4Quoter's struct has no `minHopPriceX36` (docs 705):
`quoteExactInput((address exactCurrency, PathKey[] path, uint128 exactAmount)) returns (uint256 amountOut, uint256 gasEstimate)`.
Permit2: `approve(address token, address spender, uint160 amount, uint48 expiration)` and
`allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)`.

- [ ] **Step 1: Give the fake Montra a quoter and Permit2.** In `test/helpers/montra.js`, add
  `const { PERMIT2, QUOTER } = require('../../src/montra/universal');` at the top; inside
  `montraWorld`, add `permit2: new Map()` (key `k(owner, token, spender)` → `{ amount, expiration }`)
  to the state `s`, add these two entries to `contracts` just before `...(opts.contracts || {})`:

```js
    [A.quoter]: { iface: QUOTER, fns: { quoteExactInput: ([params]) => [s.routeOut(BigInt(params.exactAmount)), 100000n] } },
    [A.permit2]: { iface: PERMIT2, fns: {
      allowance: ([u, t, sp]) => { const v = s.permit2.get(k(u, t, sp)) || { amount: 0n, expiration: 0n }; return [v.amount, v.expiration, 0n]; },
    } },
```

  and this branch to `effects(rec)` just before its final `return [];`:

```js
    if (to === A.permit2) {
      const p = PERMIT2.parseTransaction({ data });
      s.permit2.set(k(from, p.args[0], p.args[1]), { amount: BigInt(p.args[2]), expiration: BigInt(p.args[3]) });
      return [];
    }
    if (to === A.universalRouter) {
      const p = require('../../src/montra/universal').UNIVERSAL_ROUTER.parseTransaction({ data });
      const [, params] = require('ethers').AbiCoder.defaultAbiCoder().decode(['bytes', 'bytes[]'], p.args[1][0]);
      const [currencyIn, amountIn] = require('ethers').AbiCoder.defaultAbiCoder().decode(['address', 'uint256'], params[1]);
      move(currencyIn, from, A.poolManager, amountIn); // SETTLE_ALL pulls the input; the HYPE out is native and logs nothing
      s.hype += s.routeOut(BigInt(amountIn));
      return [];
    }
```

  (Hoist the two inline `require`s to the top of the file as `UNIVERSAL_ROUTER` and
  `AbiCoder.defaultAbiCoder()`; they are written inline here only to keep the snippet whole.)

- [ ] **Step 2: Write the failing tests**

`src/montra/universal.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AbiCoder, ZeroAddress } = require('ethers');
const { encodeExactIn, buildExecute, gasPath, UNIVERSAL_ROUTER } = require('./universal');

const coder = AbiCoder.defaultAbiCoder();
const MONTRA = '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327';
const KNTQ = '0xE45a355D9E9caD2Ad85F2d03e3eE3102A036ACF0';
const HOOK = '0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC';
const montraPool = { quote: KNTQ, key: { fee: 0x800000, tickSpacing: 200, hooks: HOOK } };

test('the gas path is MONTRA\'s launch pool into KNTQ, then the plain pool into HYPE', () => {
  const path = gasPath(montraPool, { fee: 3000, tickSpacing: 60 });
  assert.deepEqual(path, [
    { intermediateCurrency: KNTQ, fee: 0x800000, tickSpacing: 200, hooks: HOOK, hookData: '0x' },
    { intermediateCurrency: ZeroAddress, fee: 3000, tickSpacing: 60, hooks: ZeroAddress, hookData: '0x' },
  ]);
});

test('a MONTRA pool quoted in HYPE needs one hop', () => {
  const path = gasPath({ ...montraPool, quote: ZeroAddress }, { fee: 3000, tickSpacing: 60 });
  assert.equal(path.length, 1);
  assert.equal(path[0].intermediateCurrency, ZeroAddress);
});

test('execute is one V4_SWAP of SWAP_EXACT_IN, SETTLE_ALL, TAKE_ALL in the deployed router\'s structs', () => {
  const path = gasPath(montraPool, { fee: 3000, tickSpacing: 60 });
  const input = encodeExactIn({ currencyIn: MONTRA, path, amountIn: 1000n, minOut: 7n, currencyOut: ZeroAddress });
  const tx = buildExecute({ universalRouter: '0xa13f7611115752deb2b13813bdde16a5073e4b45', swapInput: input, deadline: 123n });
  assert.equal(tx.value, 0n);
  const [commands, inputs, deadline] = UNIVERSAL_ROUTER.decodeFunctionData('execute', tx.data);
  assert.equal(commands, '0x10');
  assert.equal(deadline, 123n);
  const [actions, params] = coder.decode(['bytes', 'bytes[]'], inputs[0]);
  assert.equal(actions, '0x070c0f');
  const [exactIn] = coder.decode(['tuple(address,tuple(address,uint24,int24,address,bytes)[],uint256[],uint128,uint128)'], params[0]);
  assert.equal(exactIn[0], MONTRA);
  assert.equal(exactIn[1].length, 2);
  assert.equal(exactIn[1][0][0], KNTQ);
  assert.deepEqual([...exactIn[2]], []);
  assert.equal(exactIn[3], 1000n);
  assert.equal(exactIn[4], 7n);
  assert.deepEqual([...coder.decode(['address', 'uint256'], params[1])], [MONTRA, 1000n]);
  assert.deepEqual([...coder.decode(['address', 'uint256'], params[2])], [ZeroAddress, 7n]);
});
```

`src/chain/swaps.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, MaxUint256 } = require('ethers');
const { A, TEST_KEY, montraWorld, testConfig, testContext } = require('../../test/helpers/montra');
const { ERC20, ROUTER } = require('../montra/abi');
const { PERMIT2, UNIVERSAL_ROUTER, MAX_UINT160 } = require('../montra/universal');
const { loadLaunch } = require('./launch');
const { buyAndBurn } = require('./burn');
const { sellForGas } = require('./gas');

const wallet = new Wallet(TEST_KEY);
const gasWorld = (opts = {}) => montraWorld({ wallet: wallet.address, ...opts });

async function setup(world, cfg = {}) {
  const ctx = testContext({ world, wallet, config: testConfig(cfg) });
  return { ctx, launch: await loadLaunch(ctx) };
}

test('buyAndBurn approves the router once, buys Moontra with MONTRA and sends it to 0x…dEaD', async () => {
  const world = montraWorld({ wallet: wallet.address });
  world.setBalance(A.montra, wallet.address, 1000n);
  const { ctx, launch } = await setup(world);
  const r = await buyAndBurn(ctx, { cycleId: 1, launch, amount: 200n });
  const [approve, swap] = world.sent.map((s) => s.tx);
  assert.deepEqual([...ERC20.decodeFunctionData('approve', approve.data)], [A.router, MaxUint256]);
  const s = ROUTER.decodeFunctionData('swapExactIn', swap.data)[0];
  assert.equal(s.recipient, A.dead);
  assert.equal(s.zeroForOne, true); // MONTRA is currency0: buying Moontra
  assert.equal(s.amountIn, 200n);
  assert.equal(r.expectedOut, 600n);
  assert.equal(s.minAmountOut, 570n); // 600 less 5%
  assert.equal(swap.value, 0n);
  assert.equal(r.bought, 600n);
  // a second burn needs no approval
  await buyAndBurn(ctx, { cycleId: 2, launch, amount: 100n });
  assert.equal(world.sent.length, 3);
});

test('sellForGas skips once the wallet holds GAS_CEILING_HYPE', async () => {
  const world = gasWorld({ hype: 2n * 10n ** 18n });
  const { ctx, launch } = await setup(world, { gasCeilingHype: 1 });
  const r = await sellForGas(ctx, { cycleId: 1, launch, amount: 100n });
  assert.equal(r.skipped, true);
  assert.equal(world.sent.length, 0);
});

test('sellForGas approves MONTRA to Permit2 and Permit2 to the router, then sells through the route', async () => {
  const world = gasWorld();
  world.setBalance(A.montra, wallet.address, 10n ** 22n);
  const { ctx, launch } = await setup(world);
  const amount = 8n * 10n ** 18n;
  const r = await sellForGas(ctx, { cycleId: 1, launch, amount });
  const [erc20, permit2, execute] = world.sent.map((s) => s.tx);
  assert.equal(erc20.to, A.montra);
  assert.deepEqual([...ERC20.decodeFunctionData('approve', erc20.data)], [A.permit2, MaxUint256]);
  assert.equal(permit2.to, A.permit2);
  const pa = PERMIT2.decodeFunctionData('approve', permit2.data);
  assert.equal(pa[0], A.montra);
  assert.equal(pa[1], A.universalRouter);
  assert.equal(pa[2], MAX_UINT160);
  assert.equal(execute.to, A.universalRouter);
  assert.equal(UNIVERSAL_ROUTER.decodeFunctionData('execute', execute.data)[0], '0x10');
  assert.equal(r.expectedOut, amount / 4000n);
  assert.equal(r.minOut, (amount / 4000n) * 9500n / 10000n);
  // the next sale reuses both approvals
  await sellForGas(ctx, { cycleId: 2, launch, amount });
  assert.equal(world.sent.length, 4);
});
```

- [ ] **Step 3: Run** — `node --test src/montra/universal.test.js src/chain/swaps.test.js`. Expected: FAIL (modules missing).

- [ ] **Step 4: Implement**

`src/montra/universal.js`:

```js
'use strict';
const { AbiCoder, Interface, ZeroAddress } = require('ethers');

const coder = AbiCoder.defaultAbiCoder();
const UNIVERSAL_ROUTER = new Interface(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
const QUOTER = new Interface([
  'function quoteExactInput((address exactCurrency, (address intermediateCurrency, uint24 fee, int24 tickSpacing, address hooks, bytes hookData)[] path, uint128 exactAmount) params) returns (uint256 amountOut, uint256 gasEstimate)',
]);
const PERMIT2 = new Interface([
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
]);
const MAX_UINT160 = (1n << 160n) - 1n;
const V4_SWAP = '0x10';
const SWAP_EXACT_IN_SETTLE_TAKE = '0x070c0f';
const EXACT_IN = 'tuple(address,tuple(address,uint24,int24,address,bytes)[],uint256[],uint128,uint128)';

const pathTuple = (path) => path.map((p) => [p.intermediateCurrency, p.fee, p.tickSpacing, p.hooks, p.hookData || '0x']);

// MONTRA → (MONTRA's own Montra pool) → its quote → (a plain v4 pool) → HYPE. If MONTRA's pool
// were quoted in HYPE the second hop would not be needed.
function gasPath(montraPool, { fee, tickSpacing }) {
  const first = { intermediateCurrency: montraPool.quote, fee: montraPool.key.fee, tickSpacing: montraPool.key.tickSpacing, hooks: montraPool.key.hooks, hookData: '0x' };
  if (montraPool.quote === ZeroAddress) return [first];
  return [first, { intermediateCurrency: ZeroAddress, fee, tickSpacing, hooks: ZeroAddress, hookData: '0x' }];
}

function encodeExactIn({ currencyIn, path, amountIn, minOut, currencyOut }) {
  const params = [
    coder.encode([EXACT_IN], [[currencyIn, pathTuple(path), [], amountIn, minOut]]),
    coder.encode(['address', 'uint256'], [currencyIn, amountIn]),
    coder.encode(['address', 'uint256'], [currencyOut, minOut]),
  ];
  return coder.encode(['bytes', 'bytes[]'], [SWAP_EXACT_IN_SETTLE_TAKE, params]);
}

function buildExecute({ universalRouter, swapInput, deadline }) {
  return { to: universalRouter, data: UNIVERSAL_ROUTER.encodeFunctionData('execute', [V4_SWAP, [swapInput], deadline]), value: 0n };
}

// The quoter is not a view; eth_call it (docs 705).
async function quoteRoute(rpc, quoter, { currencyIn, path, amountIn }) {
  const data = QUOTER.encodeFunctionData('quoteExactInput', [[currencyIn, pathTuple(path), amountIn]]);
  const out = await rpc.call('eth_call', [{ to: quoter, data }, 'latest']);
  return BigInt(QUOTER.decodeFunctionResult('quoteExactInput', out)[0]);
}

module.exports = { UNIVERSAL_ROUTER, QUOTER, PERMIT2, MAX_UINT160, gasPath, encodeExactIn, buildExecute, quoteRoute };
```

`src/chain/burn.js`:

```js
'use strict';
const { Interface } = require('ethers');
const { latestBlock } = require('../montra/call');
const { buildApprove, buildBuy, buyDirection, quoteExactIn } = require('../montra/trade');
const { allowance } = require('./balances');
const { runStep, findLogs } = require('./steps');

const TRANSFER = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);

// The buyback: MONTRA buys Moontra in Moontra's own pool through LaunchRouter, delivered straight
// to 0x…dEaD (which Montra's token excludes from rewards, docs 1464). One trade, no second send.
async function buyAndBurn(ctx, { cycleId, launch, amount, suffix = '' }) {
  const { router, poolManager } = await ctx.addresses();
  const { key, quoteIsCurrency0, token } = launch.moontra;
  const montra = ctx.config.quoteAddress;
  const approve = await runStep(ctx, {
    cycleId, leg: 'buyback', step: `approve${suffix}`, kind: 'approval', cap: 100000n,
    build: async () => ((await allowance(ctx, montra, router)) >= amount ? null : buildApprove({ token: montra, spender: router })),
  });
  const zeroForOne = buyDirection(quoteIsCurrency0);
  const expectedOut = await quoteExactIn(ctx.read, router, { key, zeroForOne, amountIn: amount });
  const slippageBps = Math.round(ctx.config.slippagePct * 100);
  const minOut = (expectedOut * BigInt(10000 - slippageBps)) / 10000n;
  const { timestamp } = await latestBlock(ctx.read);
  const swap = await runStep(ctx, {
    cycleId, leg: 'buyback', step: `swap${suffix}`, kind: 'trade', cap: 400000n,
    build: async () => buildBuy({ router, key, quoteIsCurrency0, quote: montra, amountIn: amount, minOut, recipient: ctx.config.deadAddress, deadline: BigInt(timestamp + 300) }),
  });
  let bought = null;
  if (swap.receipt) {
    const logs = findLogs(swap.receipt, { address: token, iface: TRANSFER, event: 'Transfer' })
      .filter((l) => l.args.to.toLowerCase() === ctx.config.deadAddress.toLowerCase() && l.args.from.toLowerCase() === poolManager.toLowerCase());
    if (logs.length) bought = logs.reduce((s, l) => s + BigInt(l.args.value), 0n);
  }
  return { amountIn: amount, expectedOut, minOut, bought, swap, approve };
}

module.exports = { buyAndBurn };
```

`src/chain/gas.js`:

```js
'use strict';
const { MaxUint256, ZeroAddress, parseEther } = require('ethers');
const { latestBlock, callView } = require('../montra/call');
const { buildApprove } = require('../montra/trade');
const { PERMIT2, MAX_UINT160, gasPath, encodeExactIn, buildExecute, quoteRoute } = require('../montra/universal');
const { allowance, hypeBalance } = require('./balances');
const { runStep } = require('./steps');

const PERMIT_FOR_SEC = 30 * 24 * 3600; // a month; renewed when under a day remains
const RENEW_UNDER_SEC = 24 * 3600;

// The gas share: MONTRA sold for HYPE that stays in the wallet to pay the bot's own gas.
async function sellForGas(ctx, { cycleId, launch, amount, suffix = '' }) {
  const { config } = ctx;
  const hype = await hypeBalance(ctx);
  if (config.gasCeilingHype > 0 && hype >= parseEther(String(config.gasCeilingHype))) {
    return { skipped: true, reason: `the wallet already holds ${config.gasCeilingHype} HYPE or more (GAS_CEILING_HYPE)`, hype };
  }
  const { permit2, universalRouter, quoter } = await ctx.addresses();
  const montra = config.quoteAddress;
  const path = gasPath(launch.montraPool, { fee: config.gasPoolFee, tickSpacing: config.gasPoolTickSpacing });
  const expectedOut = await quoteRoute(ctx.read, quoter, { currencyIn: montra, path, amountIn: amount });
  const slippageBps = Math.round(config.slippagePct * 100);
  const minOut = (expectedOut * BigInt(10000 - slippageBps)) / 10000n;
  const { timestamp } = await latestBlock(ctx.read);

  const erc20 = await runStep(ctx, {
    cycleId, leg: 'gas', step: `approve-permit2${suffix}`, kind: 'approval', cap: 100000n,
    build: async () => ((await allowance(ctx, montra, permit2)) >= amount ? null : buildApprove({ token: montra, spender: permit2, amount: MaxUint256 })),
  });
  const p2 = await runStep(ctx, {
    cycleId, leg: 'gas', step: `permit2-allow${suffix}`, kind: 'transfer', cap: 100000n,
    build: async () => {
      const [amt, exp] = await callView(ctx.read, { to: permit2, iface: PERMIT2, fn: 'allowance', args: [ctx.wallet.address, montra, universalRouter] });
      if (BigInt(amt) >= amount && Number(exp) > timestamp + RENEW_UNDER_SEC) return null;
      return { to: permit2, data: PERMIT2.encodeFunctionData('approve', [montra, universalRouter, MAX_UINT160, timestamp + PERMIT_FOR_SEC]), value: 0n };
    },
  });
  const swapInput = encodeExactIn({ currencyIn: montra, path, amountIn: amount, minOut, currencyOut: ZeroAddress });
  const swap = await runStep(ctx, {
    cycleId, leg: 'gas', step: `swap${suffix}`, kind: 'trade', cap: 600000n,
    build: async () => buildExecute({ universalRouter, swapInput, deadline: BigInt(timestamp + 300) }),
  });
  return { skipped: false, amountIn: amount, expectedOut, minOut, swap, approvals: { erc20, permit2: p2 } };
}

module.exports = { sellForGas };
```

- [ ] **Step 5: Run** — `npm test`. Expected: all pass. If `fakeChain`'s `swapDeadline` check
  (it decodes `swapExactIn` deadlines) refuses a swap, the deadline is wrong — it must be the
  latest block's timestamp + 300.
- [ ] **Step 6: Commit** — `git add src/montra/universal.js src/montra/universal.test.js src/chain test/helpers/montra.js && git commit -m "Buy and burn Moontra, and sell MONTRA for HYPE through the Universal Router"`

---

### Task 7: The cycle

**Files:**
- Create: `src/jobs/split.js`, `src/jobs/split.test.js`, `src/jobs/cycle.js`, `src/jobs/cycle.test.js`

**Interfaces:**
- Consumes: Tasks 3-6 (`repo`, `loadLaunch`, `recipientOf`, `claimableRaw`, `same`, `hypeBalance`,
  `tokenBalance`, `claim`, `payHolders`, `buyAndBurn`, `sellForGas`, `payDev`, `ledgerSignature`).
- Produces:
  - `splitClaim(claimedRaw: bigint, { rewardPct, burnPct, gasPct, devPct }) → { reward, burn, gas, dev }` (BigInt).
  - `createCycle({ config, repo, chain, log, warn })` → `{ run({ resumeId } = {}), resumeUnfinished(), retryLeg(id, leg), getLaunch(), checkRecipient(), lastFeeCheck() }`.
    - `run()` resolves the cycle with its steps (`getCycleWithSteps` shape) and never rejects
      unless Mongo itself fails.
    - `checkRecipient()` → `{ ok, expected, actual, at }`, kept as `lastFeeCheck()`.
    - `resumeUnfinished()` → the resumed cycles; a dry-run cycle left `running` is finished
      `failed` with `a dry-run cycle interrupted by a restart; nothing was sent`. In a dry-run
      process a live cycle left `running` is left alone (warned about), never resumed.
    - `retryLeg(id, leg)` (`leg` ∈ `reward | burn | gas | dev`) → `{ leg, status, cycle }`.
  - Step names, in order: `claim`, `reward`, `buyback`, `gas`, `dev` (plus `error` on failure).
    Step `detail` fields (load-bearing for Tasks 8-11):
    - `claim`: `{ quoteClaimed, claimedRaw }`
    - `reward`: `{ amount, amountRaw, transferSignature, receivedRaw, parked, periodFinish }` (ok) / `{ amount, amountRaw, error }` (failed) / `{ reason, amountRaw: '0' }` (skipped)
    - `buyback`: `{ quoteSpent, quoteSpentRaw, tokensBought, boughtRaw, boughtFromLog, bought: true, burned: true, expectedOutRaw, minOutRaw, approveSignature }` (ok) / `{ quoteSpent, quoteSpentRaw, error }` (failed) / `{ reason, quoteSpent: 0 }` (skipped)
    - `gas`: `{ quoteSpent, quoteSpentRaw, expectedHypeRaw, minHypeRaw }` (ok) / `{ reason, quoteSpent: 0 }` (skipped) / `{ quoteSpent, quoteSpentRaw, error }` (failed)
    - `dev`: `{ amount, amountRaw, to }` (ok) / `{ reason, amount }` (skipped) / `{ amount, amountRaw, error }` (failed)
  - Cycle status: `skipped` (nothing claimable or claimed), `complete` (the reward leg ok or
    skipped), `failed` (a pre-check or the claim failed, or the reward leg failed), `running`
    (unfinished: a send may have gone out; resumed later).
  - Cycle fields on finish: `mode:'reward'`, `quote_claimed`, `claimed_raw`, `split_raw`
    (strings), `quote_distributed`, `quote_burned`, `tokens_burned`, `quote_gas`, `hype_expected`,
    `note`, and `error` when failed. Totals count the **last** step of each leg name, so a
    recovered leg replaces its failed attempt.

- [ ] **Step 1: Write the failing tests**

`src/jobs/split.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { splitClaim } = require('./split');

const P = (r, b, g) => ({ rewardPct: r, burnPct: b, gasPct: g, devPct: +(100 - r - b - g).toFixed(6) });

test('70/20/10 splits exactly, and the legs re-add to the claim', () => {
  const s = splitClaim(10n ** 21n, P(70, 20, 10));
  assert.deepEqual(s, { reward: 7n * 10n ** 20n, burn: 2n * 10n ** 20n, gas: 10n ** 20n, dev: 0n });
});

test('rounding dust goes to holders, never below zero anywhere', () => {
  const s = splitClaim(7n, P(70, 20, 10));
  assert.equal(s.reward + s.burn + s.gas + s.dev, 7n);
  assert.deepEqual(s, { reward: 6n, burn: 1n, gas: 0n, dev: 0n });
});

test('a split under 100% leaves a dev cut', () => {
  const s = splitClaim(1000n, P(60, 20, 10));
  assert.deepEqual(s, { reward: 600n, burn: 200n, gas: 100n, dev: 100n });
});

test('fractional percentages round to basis points', () => {
  const s = splitClaim(10000n, P(33.33, 33.33, 33.33));
  assert.equal(s.reward + s.burn + s.gas + s.dev, 10000n);
  assert.equal(s.burn, 3333n);
});
```

`src/jobs/cycle.test.js` (real repository on an in-memory Mongo, fake Montra, real sender):

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { startMongo } = require('../../test/helpers/mongo');
const { A, TEST_KEY, montraWorld, testConfig, testContext } = require('../../test/helpers/montra');
const { RpcError } = require('../rpc/client');

const wallet = new Wallet(TEST_KEY);
const E = 10n ** 18n;
let mongo; let db; let repo; let createCycle;

test.before(async () => {
  mongo = await startMongo('moontra_cycle_test');
  for (const m of ['../config', '../db/index', '../db/repository']) delete require.cache[require.resolve(m)];
  db = require('../db/index');
  repo = require('../db/repository');
  ({ createCycle } = require('./cycle'));
  await db.connect();
});
test.after(async () => { await db.close(); await mongo.stop(); });

function setup({ world: w = {}, cfg = {} } = {}) {
  const world = montraWorld({ wallet: wallet.address, claimable: 1000n * E, ...w });
  world.setBalance(A.montra, wallet.address, 0n);
  const config = testConfig(cfg);
  const chain = testContext({ world, wallet, repo, config });
  const cycle = createCycle({ config, repo, chain, log: () => {}, warn: () => {} });
  return { world, cycle, chain, config };
}
const names = (c) => c.steps.map((s) => s.name);
const step = (c, n) => c.steps.filter((s) => s.name === n).pop();

test('a live cycle claims, pays holders, burns, buys gas, in that order', async () => {
  const { world, cycle } = setup();
  const c = await cycle.run();
  assert.equal(c.status, 'complete');
  assert.deepEqual(names(c), ['claim', 'reward', 'buyback', 'gas', 'dev']);
  assert.equal(c.quote_claimed, 1000);
  assert.equal(c.quote_distributed, 700);
  assert.equal(c.quote_burned, 200);
  assert.equal(c.tokens_burned, 600); // the fake pool gives 3 Moontra per MONTRA
  assert.equal(c.quote_gas, 100);
  assert.equal(step(c, 'dev').status, 'skipped');
  assert.deepEqual(world.sent.map((s) => s.tx.to), [A.hook, A.montra, A.moontra, A.montra, A.router, A.montra, A.permit2, A.universalRouter]);
  const page = await repo.getDistributionPage(50);
  assert.ok(page.rows.some((r) => r.cycle_id === c.id && r.amount_ui === 700));
  assert.ok((await repo.getBurnPage(50)).rows.some((r) => r.cycle_id === c.id));
});

test('a dry run records everything, broadcasts nothing, and serves nothing publicly', async () => {
  const { world, cycle } = setup({ cfg: { dryRun: true } });
  const c = await cycle.run();
  assert.equal(c.dry_run, 1);
  assert.equal(c.status, 'complete');
  assert.equal(world.attempts.length, 0);
  assert.match(step(c, 'claim').signature, /^dry_0x/);
  assert.ok(!(await repo.getDistributionPage(50)).rows.some((r) => r.cycle_id === c.id));
  assert.ok(!(await repo.getBurnPage(50)).rows.some((r) => r.cycle_id === c.id));
});

test('a pool that no longer pays this wallet is refused before anything is sent', async () => {
  const { world, cycle } = setup({ world: { recipient: A.dead } });
  const c = await cycle.run();
  assert.equal(c.status, 'failed');
  assert.match(c.error, /not this wallet/);
  assert.equal(world.attempts.length, 0);
  assert.equal(cycle.lastFeeCheck().ok, false);
});

test('a wallet under GAS_RESERVE_HYPE is refused before anything is sent', async () => {
  const { world, cycle } = setup({ world: { hype: 10n ** 15n } }); // 0.001 < 0.01
  const c = await cycle.run();
  assert.equal(c.status, 'failed');
  assert.match(c.error, /GAS_RESERVE_HYPE/);
  assert.equal(world.attempts.length, 0);
});

test('nothing claimable: skipped, and no claim of zero is sent', async () => {
  const { world, cycle } = setup({ world: { claimable: 0n } });
  const c = await cycle.run();
  assert.equal(c.status, 'skipped');
  assert.equal(world.attempts.length, 0);
});

test('a failed burn leaves its share in the wallet; gas and dev still run; the cycle completes', async () => {
  const { world, cycle } = setup({ world: { onSend: (rec) => { if (rec.tx.to === A.router) throw new RpcError({ code: 3, message: 'execution reverted', data: require('../montra/abi').ALL_ERRORS.encodeErrorResult('TooLittleReceived', [1n, 2n]) }); } } });
  const c = await cycle.run();
  assert.equal(c.status, 'complete');
  assert.equal(step(c, 'buyback').status, 'failed');
  assert.equal(step(c, 'gas').status, 'ok');
  assert.equal(c.quote_burned, 0);
  assert.ok((await repo.getFailedLegs()).some((s) => s.cycle_id === c.id && s.name === 'buyback'));
});

test('a failed holders\' leg fails the cycle, and the other legs still run', async () => {
  const { cycle } = setup({ world: { onSend: (rec) => { if (rec.tx.to === A.moontra) throw new RpcError({ code: 3, message: 'execution reverted', data: require('../montra/abi').ALL_ERRORS.encodeErrorResult('ZeroAddress', []) }); } } });
  const c = await cycle.run();
  assert.equal(c.status, 'failed');
  assert.match(c.error, /holders/);
  assert.equal(step(c, 'buyback').status, 'ok');
});

test('a send that may have gone out leaves the cycle unfinished; resuming settles it without resending', async () => {
  let hold = true;
  const { world, cycle } = setup({ world: { onSend: (rec) => (hold && rec.tx.to === A.moontra ? { receipt: false } : null) } });
  const c1 = await cycle.run();
  assert.equal(c1.status, 'running');
  assert.equal(step(c1, 'error').detail.unsettled, true);
  hold = false;
  const pending = world.sent.find((s) => s.tx.to === A.moontra);
  world.land(pending.hash);
  world.state.hype = 0n; // a resumed cycle does not re-run the pre-checks: its claim already landed
  const [c2] = await cycle.resumeUnfinished();
  assert.equal(c2.id, c1.id);
  assert.equal(c2.status, 'complete');
  assert.equal(world.sent.filter((s) => s.tx.to === A.hook).length, 1); // claimed once
  assert.equal(world.sent.filter((s) => s.tx.to === A.moontra).length, 1); // distributed once
});

test('an interrupted dry-run cycle is abandoned on resume, not re-run', async () => {
  const { cycle } = setup({ cfg: { dryRun: true } });
  const id = await repo.createCycle({ dryRun: true });
  await cycle.resumeUnfinished();
  const c = await repo.getCycleWithSteps(id);
  assert.equal(c.status, 'failed');
  assert.match(c.error, /dry-run cycle interrupted/);
});

test('a dry-run process leaves a live unfinished cycle alone', async () => {
  const { cycle } = setup({ cfg: { dryRun: true } });
  const id = await repo.createCycle({ dryRun: false });
  await cycle.resumeUnfinished();
  const c = await repo.getCycleWithSteps(id);
  assert.equal(c.status, 'running');
  await repo.finishCycle(id, { status: 'failed', error: 'test cleanup' }); // keep later tests' unfinished list clean
});

test('retryLeg re-runs a failed burn with its recorded share and updates the totals', async () => {
  let refuse = true;
  const { world, cycle } = setup({ world: { onSend: (rec) => { if (refuse && rec.tx.to === A.router) throw new RpcError({ code: 3, message: 'execution reverted', data: require('../montra/abi').ALL_ERRORS.encodeErrorResult('TooLittleReceived', [1n, 2n]) }); } } });
  const c = await cycle.run();
  assert.equal(c.quote_burned, 0);
  refuse = false;
  const r = await cycle.retryLeg(c.id, 'burn');
  assert.equal(r.status, 'ok');
  assert.equal(r.cycle.quote_burned, 200);
  assert.ok(world.sent.some((s) => s.tx.to === A.router));
  await assert.rejects(cycle.retryLeg(c.id, 'burn'), /no failed buyback/);
});

test('a dev cut is forwarded when DEV_PAYOUT_ADDRESS is set', async () => {
  const { cycle } = setup({ cfg: { rewardPct: 60, devPct: 10, devPayoutAddress: A.dead } });
  const c = await cycle.run();
  assert.equal(step(c, 'dev').status, 'ok');
  assert.equal(step(c, 'dev').detail.amount, 100);
});
```

- [ ] **Step 2: Run** — `node --test src/jobs`. Expected: FAIL (modules missing).

- [ ] **Step 3: Implement**

`src/jobs/split.js`:

```js
'use strict';
// Split a claim in base units. Burn, gas and dev are each their percentage, rounded down to a
// basis point and then to a base unit; the holders' leg is the remainder, so rounding dust goes to
// holders and the four always re-add to the claim exactly.
const bps = (pct) => BigInt(Math.floor(pct * 100 + 1e-6));

function splitClaim(claimedRaw, { burnPct, gasPct, devPct }) {
  const claimed = BigInt(claimedRaw);
  const burn = (claimed * bps(burnPct)) / 10000n;
  const gas = (claimed * bps(gasPct)) / 10000n;
  const dev = (claimed * bps(devPct)) / 10000n;
  const reward = claimed - burn - gas - dev;
  if (reward < 0n) throw new Error('the split exceeds the claim; check REWARD_PCT, BURN_PCT and GAS_PCT');
  return { reward, burn, gas, dev };
}

module.exports = { splitClaim };
```

`src/jobs/cycle.js`:

```js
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
```

- [ ] **Step 4: Run** — `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** — `git add src/jobs && git commit -m "Run a cycle: claim, holders first, then burn, gas and the dev cut; resume what a crash left"`

---

### Task 8: The scheduler, the gauge and Montra's API

**Files:**
- Create: `src/jobs/scheduler.js`, `src/jobs/scheduler.test.js`
- Create (ported verbatim, with tests): `src/services/cache.js`, `src/services/nextrun.js`,
  `src/services/fetchJson.js` (+ `.test.js` each)
- Create (ported with the changes below, with tests): `src/services/feegauge.js`,
  `src/services/rewards.js`, `src/services/rewardsfeed.js`, `src/services/burns.js`,
  `src/services/burnsfeed.js`
- Create (new): `src/services/montra.js`, `src/services/montra.test.js`
- Not ported: `creatorfees`, `marketdata`, `quoteprice`, `rewardprice`, `holders`, `curvemarket`
  (Montra's API card and `/api/config` replace them all).

**Interfaces:**
- Consumes: `cycle` (Task 7: `run`, `resumeUnfinished`, `getLaunch`, `checkRecipient`),
  `claimableRaw` (Task 4), `repo.setDistributionState`, `repo.getUnfinishedCycles`,
  `repo.getDistributionState`, `repo.getDistributedTotal`, `repo.getDistributionPage`,
  `repo.getBurnTotal`, `repo.getBurnPage` (Task 3).
- Produces:
  - `src/jobs/scheduler.js`: `createRewardScheduler({ config, repo, cycle, chain, getPriceUsd, readClaimable, cronLib, log, warn })`
    → `{ start, stop, pause, resume, triggerNow, pollOnce, getState, exclusive }`, and the pure
    `planTasks`, `shouldFire`, `gaugeThreshold`, `finishedGauge` (ported verbatim).
    `exclusive(fn)` runs `fn()` under the same run flag as a cycle (so a recovery and a cycle
    never send from the wallet at once): `{ skipped: true, reason: 'cycle already running' }`
    while one runs, else `fn`'s result; the flag is released in `finally`. Test it: while a
    `triggerNow` is in flight, `exclusive` answers skipped; afterwards it runs `fn`.
    `readClaimable(launch) → Promise<bigint>` defaults to `(l) => claimableRaw(chain, l)`;
    `getPriceUsd() → Promise<number|null>` is MONTRA's USD.
    `getState()` → `{ triggerMode, pollSchedule, triggerSchedule, claimEveryUsd, claimEveryTokens, paused, isRunning, lastRunAt, lastResult, lastClaimable, lastPriceUsd, lastClaimableUsd, lastTrigger, startedAt }`.
    `triggerNow()` → the cycle, or `{ skipped: true, reason }`.
  - `src/services/montra.js`: `parseCard(card, { tokenDecimals, quoteDecimals })` →
    `{ priceUsd, marketCapUsd, holders, supply, feesEarned }` (numbers or `null`; `supply` in
    whole tokens; `feesEarned` = `stats.creatorFees + stats.harvestedQuote` in whole MONTRA),
    `parseQuotePrice(apiConfig, quoteAddress)` → `{ priceUsd }`, `fetchTokenCard({ fetchFn })`,
    `fetchQuotePrice({ fetchFn })`, `getTokenCard()`, `getQuotePrice()` (cached `marketTtlMs`),
    `EMPTY_CARD`.
  - The gauge (`state` doc `distribution`), written by the scheduler: `{ collectedQuote,
    collectedUsd, priceUsd, thresholdUsd, thresholdQuote, triggerMode, status, lastDistributionId,
    lastDistributionAt, at }`. `feegauge.buildGauge` serves `{ collectedUsd, thresholdUsd, status,
    lastDistributionId, lastDistributionAt, collectedQuote, priceUsd, thresholdQuote, triggerMode,
    asOf }` — artificialneko-api's shape without `accruedUsd` and `pendingSweepUsd` (Montra's
    claimable already includes everything a sweep would move).

**Port changes, file by file:**
- `fetchJson.js`: verbatim. In its test, the UA regex becomes
  `/^Mozilla\/5\.0 \(compatible; [a-z][a-z-]*\/\d+\.\d+\.\d+(; \+https:\/\/[^)]+)?\)$/` (this
  package is named `moontra` and has no homepage).
- `feegauge.js`: verbatim except `buildGauge` drops `accruedUsd` and `pendingSweepUsd`; comments
  name MONTRA, not NVDA or pons.
- `rewards.js`: `getDistributedTotal(config.quoteAddress)`; `totalRewarded` is its `totalUi`.
- `rewardsfeed.js`: reads `repo.getDistributionPage(limit, cursor)`; `toRow(row, base)` →
  `{ id: String(row.id), type: 'distribution', wallet: row.token, amount: row.amount_ui ?? 0, txHash: row.signature, transferTxHash: row.transfer_signature ?? null, txUrl: txUrlFor(row.signature, base), parked: row.parked ?? null, at: <epoch ms of created_at> | null }`.
  `wallet` is the Moontra token: a distribution pays every holder through it.
- `burns.js`, `burnsfeed.js`: verbatim (they read the `buyback` steps Task 7 writes).
- `cache.js`, `nextrun.js`: verbatim.

- [ ] **Step 1: Port** the verbatim and changed services with their tests, as listed.

- [ ] **Step 2: Write the failing tests for the new code**

`src/services/montra.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.TOKEN_ADDRESS = '0x7A11000000000000000000000000000000007a11';
delete require.cache[require.resolve('../config')];
const { parseCard, parseQuotePrice, fetchTokenCard, fetchQuotePrice } = require('./montra');

const CARD = {
  priceUsd: 0.0033357404092258683, marketCapUsd: 3324915.6623409023, holders: 1787,
  supply: '1000000000000000000000000000',
  stats: { creatorFees: '829725641110277695717', harvestedQuote: '45777544311991594142' },
};

test('the card gives price, market cap, holders, supply and fees earned', () => {
  const c = parseCard(CARD, { tokenDecimals: 18, quoteDecimals: 18 });
  assert.equal(c.priceUsd, CARD.priceUsd);
  assert.equal(c.marketCapUsd, CARD.marketCapUsd);
  assert.equal(c.holders, 1787);
  assert.equal(c.supply, 1e9);
  assert.ok(Math.abs(c.feesEarned - 875.503185421) < 1e-6);
});

test('a missing or malformed field is null, never 0', () => {
  assert.deepEqual(parseCard({}), { priceUsd: null, marketCapUsd: null, holders: null, supply: null, feesEarned: null });
  assert.deepEqual(parseCard(null), { priceUsd: null, marketCapUsd: null, holders: null, supply: null, feesEarned: null });
  assert.equal(parseCard({ priceUsd: 'x', stats: { creatorFees: '1.5' } }).feesEarned, null);
});

test('MONTRA\'s price comes from /api/config\'s quote list', () => {
  const cfg = { quotes: [{ address: '0x0000000000000000000000000000000000000000', usd: 66 }, { address: '0x063f7cc5339f92a5fd7baf3d22233044fda1f327', usd: 0.0165 }] };
  assert.deepEqual(parseQuotePrice(cfg, '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327'), { priceUsd: 0.0165 });
  assert.deepEqual(parseQuotePrice({ quotes: [] }, '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327'), { priceUsd: null });
});

test('the token card is fetched by its lowercased address', async () => {
  const seen = [];
  await fetchTokenCard({ fetchFn: async (url) => { seen.push(url); return CARD; } });
  assert.equal(seen[0], 'https://api.montramarkets.xyz/api/tokens/0x7a11000000000000000000000000000000007a11');
  await fetchQuotePrice({ fetchFn: async (url) => { seen.push(url); return { quotes: [] }; } });
  assert.equal(seen[1], 'https://api.montramarkets.xyz/api/config');
});
```

`src/jobs/scheduler.test.js` — port artificialneko-api's pure-function tests for `planTasks`,
`shouldFire`, `gaugeThreshold`, `finishedGauge` verbatim (symbols aside), then replace its
`pollOnce`/`triggerNow` tests with these:

```js
const { createRewardScheduler } = require('./scheduler');

function harness({ claimable = 10n ** 18n, price = 30, unfinished = [], over = {} } = {}) {
  const gauges = []; const runs = [];
  const config = { tokenAddress: '0x7A11000000000000000000000000000000007a11', quoteDecimals: 18, quoteSymbol: 'MONTRA',
    triggerMode: 'accumulation', claimEveryUsd: 25, claimEveryTokens: 1000, pollSchedule: '* * * * *', triggerSchedule: '0 * * * *', ...over };
  const repo = { setDistributionState: async (p) => gauges.push(p), getUnfinishedCycles: async () => unfinished };
  const cycle = {
    getLaunch: async () => ({}), checkRecipient: async () => ({ ok: true }), resumeUnfinished: async () => [],
    run: async () => { runs.push(1); return { id: 9, status: 'complete', quote_distributed: 0.7, finished_at: '2026-11-28T00:00:00.000Z' }; },
  };
  const s = createRewardScheduler({ config, repo, cycle, chain: {}, getPriceUsd: async () => { if (price === null) throw new Error('down'); return price; }, readClaimable: async () => claimable, log: () => {}, warn: () => {} });
  return { s, gauges, runs };
}

test('a trigger tick over the threshold runs a cycle and marks the gauge distributed', async () => {
  const { s, gauges, runs } = harness(); // 1 MONTRA × $30 ≥ $25
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.ran, true);
  assert.equal(runs.length, 1);
  assert.equal(gauges[0].status, 'distributing');
  assert.equal(gauges.at(-1).lastDistributionId, '9');
});

test('below the threshold the tick holds and writes a collecting gauge', async () => {
  const { s, gauges, runs } = harness({ price: 10 });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.ran, false);
  assert.match(r.reason, /below the accumulation threshold/);
  assert.equal(runs.length, 0);
  assert.equal(gauges[0].status, 'collecting');
});

test('accumulation mode holds when the price is unavailable', async () => {
  const { s, runs } = harness({ price: null });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.match(r.reason, /price unavailable/);
  assert.equal(runs.length, 0);
});

test('a gauge tick never runs a cycle', async () => {
  const { s, runs } = harness();
  const r = await s.pollOnce('gauge', { mayFire: false });
  assert.match(r.reason, /waiting for the next trigger window/);
  assert.equal(runs.length, 0);
});

test('paused: no tick runs', async () => {
  const { s } = harness();
  s.pause();
  assert.deepEqual(await s.pollOnce('trigger', { mayFire: true }), { ran: false, reason: 'paused' });
});

test('an unfinished cycle that stays unfinished holds the trigger', async () => {
  const { s, runs } = harness({ unfinished: [{ id: 3 }] });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.ran, false);
  assert.match(r.reason, /unfinished/);
  assert.equal(runs.length, 0);
});

test('triggerNow runs whatever the threshold, and refuses while a cycle runs', async () => {
  const { s, runs } = harness({ price: 1 });
  const c = await s.triggerNow();
  assert.equal(c.id, 9);
  assert.equal(runs.length, 1);
});

test('without TOKEN_ADDRESS nothing is claimable', async () => {
  const { s } = harness({ over: { tokenAddress: null } });
  const r = await s.pollOnce('trigger', { mayFire: true });
  assert.equal(r.reason, 'nothing claimable');
});

test('getState names both schedules', () => {
  const { s } = harness();
  const st = s.getState();
  assert.equal(st.triggerSchedule, '0 * * * *');
  assert.equal(st.pollSchedule, '* * * * *');
});
```

- [ ] **Step 3: Run** — `node --test src/services src/jobs/scheduler.test.js`. Expected: the new tests FAIL.

- [ ] **Step 4: Implement**

`src/services/montra.js`:

```js
'use strict';
const config = require('../config');
const { cached } = require('./cache');
const { fetchJson } = require('./fetchJson');

const EMPTY_CARD = Object.freeze({ priceUsd: null, marketCapUsd: null, holders: null, supply: null, feesEarned: null });
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const digits = (v) => (v !== null && v !== undefined && /^\d+$/.test(String(v)) ? String(v) : null);
const whole = (raw, decimals) => (raw === null ? null : Number(BigInt(raw)) / 10 ** decimals);

// Montra's token card, GET /api/tokens/{token} (docs 1998-2024). marketCapUsd is fully diluted;
// Montra's API gives no USD liquidity, so the stats serve liquidityUsd as null.
function parseCard(card, { tokenDecimals = 18, quoteDecimals = 18 } = {}) {
  if (!card || typeof card !== 'object') return { ...EMPTY_CARD };
  const stats = card.stats || {};
  const fees = digits(stats.creatorFees);
  const harvested = stats.harvestedQuote === undefined ? '0' : digits(stats.harvestedQuote);
  return {
    priceUsd: finite(card.priceUsd),
    marketCapUsd: finite(card.marketCapUsd),
    holders: Number.isInteger(card.holders) ? card.holders : null,
    supply: whole(digits(card.supply), tokenDecimals),
    feesEarned: fees !== null && harvested !== null ? whole(String(BigInt(fees) + BigInt(harvested)), quoteDecimals) : null,
  };
}

async function fetchTokenCard({ fetchFn = fetchJson } = {}) {
  if (!config.tokenAddress) return { ...EMPTY_CARD };
  const card = await fetchFn(`${config.montraApi}/api/tokens/${config.tokenAddress.toLowerCase()}`, { headers: { accept: 'application/json' } });
  return parseCard(card, config);
}

// MONTRA's USD, from the quote list in GET /api/config.
function parseQuotePrice(apiConfig, quoteAddress) {
  const q = ((apiConfig && apiConfig.quotes) || []).find((x) => String(x.address).toLowerCase() === String(quoteAddress).toLowerCase());
  return { priceUsd: q ? finite(q.usd) : null };
}

async function fetchQuotePrice({ fetchFn = fetchJson } = {}) {
  return parseQuotePrice(await fetchFn(`${config.montraApi}/api/config`, { headers: { accept: 'application/json' } }), config.quoteAddress);
}

const getTokenCard = cached(config.marketTtlMs, () => fetchTokenCard());
const getQuotePrice = cached(config.marketTtlMs, () => fetchQuotePrice());

module.exports = { parseCard, parseQuotePrice, fetchTokenCard, fetchQuotePrice, getTokenCard, getQuotePrice, EMPTY_CARD };
```

`src/jobs/scheduler.js` — copy `planTasks`, `shouldFire`, `gaugeThreshold` and `finishedGauge`
verbatim from artificialneko-api `src/jobs/scheduler.js` (map §5), then:

```js
function createRewardScheduler({ config, repo, cycle, chain, getPriceUsd, readClaimable, cronLib = require('node-cron'), log = (m) => console.log(`[moontra-bot] ${m}`), warn = (m) => console.warn(`[moontra-bot] ${m}`) }) {
  const readRaw = readClaimable || ((launch) => require('../chain/launch').claimableRaw(chain, launch));
  const state = { tasks: [], paused: false, isRunning: false, lastRunAt: null, lastResult: null, lastClaimable: null, lastPriceUsd: null, lastClaimableUsd: null, lastTrigger: null, startedAt: null };

  async function getClaimable() {
    if (!config.tokenAddress) return 0;
    const launch = await cycle.getLaunch();
    const fee = await cycle.checkRecipient();
    if (!fee.ok) warn(`Moontra's creator fees go to ${fee.actual}, not this wallet ${fee.expected}`);
    return Number(require('ethers').formatUnits(await readRaw(launch), config.quoteDecimals));
  }

  async function recordGauge(patch) {
    try { await repo.setDistributionState(patch); } catch (err) { warn(`gauge write failed: ${err.message}`); }
  }

  // An unfinished cycle is settled and resumed first; a new one never starts beside it.
  async function runGuarded() {
    await cycle.resumeUnfinished();
    if ((await repo.getUnfinishedCycles()).length) return { held: true, reason: 'an earlier cycle is unfinished — waiting for a send that may have gone out to settle' };
    const c = await cycle.run();
    state.lastResult = { id: c.id, status: c.status };
    await recordGauge(finishedGauge(c));
    return { cycle: c };
  }

  async function pollOnce(trigger, { mayFire = true } = {}) {
    if (state.paused) return { ran: false, reason: 'paused' };
    if (mayFire && state.isRunning) { log('trigger tick skipped — a cycle is already running'); return { ran: false, reason: 'cycle already running' }; }
    if (mayFire) state.isRunning = true;
    try {
      const claimable = await getClaimable();
      state.lastClaimable = claimable;
      let priceUsd = null;
      try { priceUsd = await getPriceUsd(); } catch (err) { warn(`${config.quoteSymbol} price unavailable: ${err.message}`); }
      state.lastPriceUsd = priceUsd;
      const gate = shouldFire({ claimableQuote: claimable, priceUsd, triggerMode: config.triggerMode, claimEveryUsd: config.claimEveryUsd, claimEveryTokens: config.claimEveryTokens, symbol: config.quoteSymbol });
      state.lastClaimableUsd = gate.usd;
      const priced = typeof priceUsd === 'number' && Number.isFinite(priceUsd) && priceUsd > 0;
      const t = gaugeThreshold({ triggerMode: config.triggerMode, claimEveryUsd: config.claimEveryUsd, claimEveryTokens: config.claimEveryTokens, priceUsd });
      await recordGauge({
        collectedQuote: claimable, collectedUsd: priced ? claimable * priceUsd : gate.usd, priceUsd,
        thresholdUsd: t.thresholdUsd, thresholdQuote: t.thresholdQuote, triggerMode: config.triggerMode,
        status: gate.fire && mayFire ? 'distributing' : 'collecting',
      });
      if (mayFire) state.lastTrigger = { at: new Date().toISOString(), fired: gate.fire, reason: gate.reason, usd: gate.usd };
      if (!gate.fire) {
        if (mayFire) log(`trigger tick held — ${gate.reason}`);
        return { ran: false, claimable, usd: gate.usd, reason: gate.reason };
      }
      if (!mayFire) return { ran: false, claimable, usd: gate.usd, reason: `${gate.reason} — waiting for the next trigger window` };
      state.lastRunAt = new Date().toISOString();
      const r = await runGuarded();
      if (r.held) { await recordGauge({ status: 'collecting' }); return { ran: false, claimable, usd: gate.usd, reason: r.reason }; }
      return { ran: true, claimable, usd: gate.usd, cycle: r.cycle };
    } finally {
      if (mayFire) state.isRunning = false;
    }
  }

  // POST /run: no gate and no pause check, as in artificialneko-api.
  async function triggerNow() {
    if (state.isRunning) return { skipped: true, reason: 'cycle already running' };
    state.isRunning = true;
    try {
      state.lastRunAt = new Date().toISOString();
      await recordGauge({ status: 'distributing' });
      const r = await runGuarded();
      if (r.held) { await recordGauge({ status: 'collecting' }); return { skipped: true, reason: r.reason }; }
      return r.cycle;
    } finally {
      state.isRunning = false;
    }
  }

  function getState() {
    return {
      triggerMode: config.triggerMode, pollSchedule: config.pollSchedule, triggerSchedule: config.triggerSchedule,
      claimEveryUsd: config.claimEveryUsd, claimEveryTokens: config.claimEveryTokens,
      paused: state.paused, isRunning: state.isRunning, lastRunAt: state.lastRunAt, lastResult: state.lastResult,
      lastClaimable: state.lastClaimable, lastPriceUsd: state.lastPriceUsd, lastClaimableUsd: state.lastClaimableUsd,
      lastTrigger: state.lastTrigger, startedAt: state.startedAt,
    };
  }

  function start() {
    if (state.tasks.length) return getState();
    const plan = planTasks({ pollSchedule: config.pollSchedule, triggerSchedule: config.triggerSchedule });
    state.startedAt = new Date().toISOString();
    state.tasks = plan.map((t) => cronLib.schedule(t.schedule, () => pollOnce(t.trigger, { mayFire: t.mayFire }).catch((err) => warn(`tick failed: ${err.message}`))));
    log(`scheduler started: ${config.triggerMode} mode, poll ${config.pollSchedule}, trigger ${config.triggerSchedule}`);
    return getState();
  }
  function stop() { for (const t of state.tasks) t.stop(); state.tasks = []; }
  const pause = () => { state.paused = true; return getState(); };
  const resume = () => { state.paused = false; return getState(); };

  // Anything else that sends from the wallet (a leg recovery) runs under the cycle's run flag.
  async function exclusive(fn) {
    if (state.isRunning) return { skipped: true, reason: 'cycle already running' };
    state.isRunning = true;
    try { return await fn(); } finally { state.isRunning = false; }
  }

  return { start, stop, pause, resume, triggerNow, pollOnce, getState, exclusive };
}

module.exports = { createRewardScheduler, planTasks, shouldFire, gaugeThreshold, finishedGauge };
```

(Hoist the two inline `require`s — `../chain/launch` and `ethers` — to the top of the file.)

- [ ] **Step 5: Run** — `npm test`. Expected: all pass.
- [ ] **Step 6: Commit** — `git add src/services src/jobs/scheduler.js src/jobs/scheduler.test.js && git commit -m "Poll the claimable MONTRA every minute and pay on the hour, priced by Montra's API"`

---

### Task 9: The public stats API

**Files:**
- Create (ported): `server.js`, `src/routes/token.js`, `src/routes/rewards.js`,
  `src/routes/distribution.js`, `src/routes/burns.js`, and tests `src/routes/{token,rewards,errors}.test.js`
- Create (rewritten): `src/routes/stats.js`, `src/routes/stats.test.js`

**Interfaces:**
- Consumes: `getTokenCard`, `getQuotePrice` (Task 8 `services/montra`), `getRewards`, `getBurns`,
  `getGauge`, `getFeedPage` (rewards and burns feeds), `secondsUntilNext` (Task 8).
- Produces: the public routes, mounted at `/` and `/api`, exactly as artificialneko-api's (map §4),
  with these differences:
  - `GET /` → `{ name: 'moontra', description: 'Rewards bot and stats API for Moontra on Montra (Elysium)', token: { symbol, address }, endpoints: [...same list] }`.
  - `GET /token` → `buildToken({ name, symbol, tokenAddress })` with `chain: 'Elysium (Montra)'`.
  - `GET /rewards`: rows come from the distributions feed; each `Tx` also carries `type: 'distribution'`.
  - `GET /stats` → `buildStats(...)` below.
- `buildStats({ card = {}, rewards = {}, burns = {}, quote = {}, gauge = {}, symbol, rewardSymbol, tokenAddress, supplyFallback = null })`
  returns every one of these keys, `null` when unknown:

| key | value |
| --- | --- |
| `marketCap`, `market_cap_usd` | `card.marketCapUsd` |
| `priceUsd`, `price` | `card.priceUsd` |
| `liquidityUsd` | always `null` (Montra's API has no USD liquidity) |
| `holders`, `totalHolders` | `card.holders` |
| `totalRewarded`, `rewardDistributed` | `rewards.totalRewarded` (MONTRA) |
| `totalRewardedUsd`, `total_distributed_usd`, `rewarded`, `rewardUsd`, `totalDistributed` | `totalRewarded × quote.priceUsd` |
| `totalBurned`, `burnQuoteSpent`, `burns` | from `burns` |
| `totalBurnedUsd` | `totalBurned × card.priceUsd` |
| `burnedPctOfSupply` | `totalBurned / (card.supply ?? supplyFallback) × 100` |
| `feesEarned` | `card.feesEarned` (MONTRA) |
| `feesEarnedUsd` | `feesEarned × quote.priceUsd` |
| `claimable` | `gauge.collectedQuote` |
| `claimableUsd` | `claimable × quote.priceUsd` |
| `claimTrigger` | `gauge.thresholdQuote` if > 0 |
| `claimProgressPct` | `min(100, claimable / claimTrigger × 100)` |
| `claimableAsOf` | `gauge.asOf` when `claimable` is known |
| `symbol`, `rewardSymbol`, `tokenAddress` | from config (`rewardSymbol` = `config.quoteSymbol`) |
| `updatedAt` | `new Date().toISOString()` |

  The artificialneko-only keys are not served: `nvdaClaimable`, `nvdaClaimableUsd`,
  `nvdaClaimTrigger`, `nvdaRewarded`, `ketDistributed`, `sweeps`, `pendingSweepUsd`.
  The route runs `Promise.allSettled([getTokenCard(), getRewards(), getBurns(), getQuotePrice(), getGauge()])`;
  a rejected source becomes `{}` with one `console.warn`, so one dead upstream never takes the
  tile set down.

- [ ] **Step 1: Write the failing tests** — port `token.test.js`, `rewards.test.js` and
  `errors.test.js` (chain name `Elysium (Montra)`, package name `moontra`, `[moontra]` prefix),
  and write `src/routes/stats.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildStats } = require('./stats');

const base = { symbol: 'MOONTRA', rewardSymbol: 'MONTRA', tokenAddress: '0x7a11000000000000000000000000000000007a11' };

test('every key is present and null when nothing is known', () => {
  const s = buildStats(base);
  for (const k of ['marketCap', 'priceUsd', 'liquidityUsd', 'holders', 'totalRewarded', 'totalRewardedUsd', 'totalBurned', 'totalBurnedUsd', 'burnedPctOfSupply', 'feesEarned', 'feesEarnedUsd', 'claimable', 'claimableUsd', 'claimTrigger', 'claimProgressPct', 'claimableAsOf']) {
    assert.ok(k in s, k);
    assert.equal(s[k], null, k);
  }
  assert.equal(s.symbol, 'MOONTRA');
  assert.equal(s.rewardSymbol, 'MONTRA');
});

test('values are priced in the right asset', () => {
  const s = buildStats({
    ...base,
    card: { priceUsd: 0.002, marketCapUsd: 2_000_000, holders: 1500, supply: 1e9, feesEarned: 50_000 },
    rewards: { totalRewarded: 35_000 },
    burns: { totalBurned: 10_000_000, burnQuoteSpent: 10_000, burns: 4 },
    quote: { priceUsd: 0.0165 },
    gauge: { collectedQuote: 500, thresholdQuote: 1000, asOf: '2026-11-28T10:00:00.000Z' },
  });
  assert.equal(s.marketCap, 2_000_000);
  assert.equal(s.holders, 1500);
  assert.ok(Math.abs(s.totalRewardedUsd - 577.5) < 1e-9); // MONTRA × MONTRA's price
  assert.ok(Math.abs(s.totalBurnedUsd - 20_000) < 1e-9); // Moontra × Moontra's price
  assert.equal(s.burnedPctOfSupply, 1);
  assert.ok(Math.abs(s.feesEarnedUsd - 825) < 1e-9);
  assert.equal(s.claimProgressPct, 50);
  assert.equal(s.claimableAsOf, '2026-11-28T10:00:00.000Z');
  assert.equal(s.liquidityUsd, null);
});

test('the supply fallback is used only when the card has no supply', () => {
  const s = buildStats({ ...base, burns: { totalBurned: 5 }, supplyFallback: 100 });
  assert.equal(s.burnedPctOfSupply, 5);
});

test('none of artificialneko\'s NVDA or pons keys leak through', () => {
  const s = buildStats(base);
  for (const k of ['nvdaClaimable', 'nvdaClaimableUsd', 'nvdaClaimTrigger', 'nvdaRewarded', 'ketDistributed', 'sweeps', 'pendingSweepUsd']) assert.equal(k in s, false, k);
});
```

- [ ] **Step 2: Run** — `node --test src/routes`. Expected: FAIL.

- [ ] **Step 3: Implement** — port the routes and `server.js` (map §1 and §4: middleware order,
  `no-store`, CORS allowlist with the one-warning-per-origin log, double mounting, the 404 and the
  500 handler that never echoes the error), and write `src/routes/stats.js`:

```js
'use strict';
const express = require('express');
const config = require('../config');
const { getTokenCard, getQuotePrice } = require('../services/montra');
const { getRewards } = require('../services/rewards');
const { getBurns } = require('../services/burns');
const { getGauge } = require('../services/feegauge');

const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const times = (a, b) => (n(a) !== null && n(b) !== null ? a * b : null);

function buildStats({ card = {}, rewards = {}, burns = {}, quote = {}, gauge = {}, symbol, rewardSymbol, tokenAddress, supplyFallback = null }) {
  const priceUsd = n(card.priceUsd);
  const marketCap = n(card.marketCapUsd);
  const holders = n(card.holders);
  const totalRewarded = n(rewards.totalRewarded);
  const rewardUsd = times(totalRewarded, quote.priceUsd);
  const totalBurned = n(burns.totalBurned);
  const supply = n(card.supply) ?? n(supplyFallback);
  const feesEarned = n(card.feesEarned);
  const claimable = n(gauge.collectedQuote);
  const claimTrigger = n(gauge.thresholdQuote) > 0 ? gauge.thresholdQuote : null;
  return {
    marketCap, market_cap_usd: marketCap,
    priceUsd, price: priceUsd, liquidityUsd: null,
    holders, totalHolders: holders,
    totalRewarded, rewardDistributed: totalRewarded,
    totalRewardedUsd: rewardUsd, total_distributed_usd: rewardUsd, rewarded: rewardUsd, rewardUsd, totalDistributed: rewardUsd,
    totalBurned, burnQuoteSpent: n(burns.burnQuoteSpent), burns: n(burns.burns),
    totalBurnedUsd: times(totalBurned, priceUsd),
    burnedPctOfSupply: totalBurned !== null && supply ? (totalBurned / supply) * 100 : null,
    feesEarned, feesEarnedUsd: times(feesEarned, quote.priceUsd),
    claimable, claimableUsd: times(claimable, quote.priceUsd), claimTrigger,
    claimProgressPct: claimable !== null && claimTrigger ? Math.min(100, (claimable / claimTrigger) * 100) : null,
    claimableAsOf: claimable !== null ? gauge.asOf ?? null : null,
    symbol, rewardSymbol, tokenAddress,
    updatedAt: new Date().toISOString(),
  };
}

const router = express.Router();
router.get('/stats', async (req, res, next) => {
  try {
    const names = ['card', 'rewards', 'burns', 'quote', 'gauge'];
    const settled = await Promise.allSettled([getTokenCard(), getRewards(), getBurns(), getQuotePrice(), getGauge()]);
    const parts = {};
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') parts[names[i]] = r.value || {};
      else { parts[names[i]] = {}; console.warn(`[moontra] stats: ${names[i]} unavailable: ${r.reason && r.reason.message}`); }
    });
    res.json(buildStats({ ...parts, symbol: config.tokenSymbol, rewardSymbol: config.quoteSymbol, tokenAddress: config.tokenAddress, supplyFallback: config.tokenTotalSupply }));
  } catch (err) {
    next(err);
  }
});

module.exports = { router, buildStats };
```

- [ ] **Step 4: Run** — `npm test`. Expected: all pass. `server.js` must never require
  `src/chain/*`, `src/send/*` or touch `config.wallet`; add to `errors.test.js`:
  `assert.equal(Object.keys(require.cache).some((p) => /[\\/]src[\\/](chain|send)[\\/]/.test(p)), false)` after requiring `server.js`.
- [ ] **Step 5: Commit** — `git add server.js src/routes && git commit -m "Serve Moontra's stats, rewards, burns and gauge, from the ledger and Montra's API"`

---

### Task 10: The bot process and the operator API

**Files:**
- Create: `bot.js`, `src/routes/operator.js`, `src/routes/operator.test.js`,
  `src/middleware/auth.js` (verbatim from artificialneko-api)

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `buildStatus({ config, scheduler, feeCheck, walletAddress, ephemeral, hype, montra, claimable, priceUsd, launch, problems, unfinished, unsettled, failedLegs })` →
    ```
    { dryRun, tokenSymbol, rewardSymbol,
      feeRecipientOk: boolean|null, creatorFeeRecipient: string|null,
      claimableQuote: number|null, claimableUsd: number|null, montraPriceUsd: number|null,
      trigger: { mode, claimEveryTokens, claimEveryUsd, schedule, pollSchedule },
      split: { rewardPct, burnPct, gasPct, devPct, devPayoutAddress },
      wallet: { address, ephemeral, hypeBalance: number|null, montraBalance: number|null, gasReserveHype, gasCeilingHype },
      launch: { token, poolId, hook, trustProblems: string[] } | null,
      unfinishedCycles: number[], unsettledSends: number,
      failedLegs: { cycleId, leg, error, at }[],
      scheduler: <getState()> }
    ```
  - `createOperatorRouter({ config, scheduler, cycle, chain, repo, getPriceUsd })` → an Express
    router behind `requireApiKey`: `GET /status`, `POST /run` (the cycle, or `409 {skipped:true, reason}`),
    `POST /pause`, `POST /resume` (each `200` with `getState()`), and `POST /recover` with JSON
    `{ cycle: <id>, leg: 'reward'|'burn'|'gas'|'dev', confirm: true }`: `400` unless `confirm` is
    `true` and the fields are valid; otherwise `scheduler.exclusive(() => cycle.retryLeg(cycle, leg))`
    → `200` with `{ leg, status, cycle }`, `409 {skipped:true, reason}` while a cycle runs, or
    `422 {error: <retryLeg's message>}` when retryLeg refuses (no failed leg, dry run, short
    balance, may-have-gone-out). Recovery runs only inside the bot, so one process sends from the
    wallet; unknown → `404 {error:'not found'}`. Test `POST /recover`: 400 without `confirm`,
    409 while running, 422 carrying retryLeg's message, 200 passing `cycle` and `leg` through.
  - `bot.js` exports `{ buildApp, main }` and runs `main()` only when `require.main === module`.

- [ ] **Step 1: Write the failing tests** — `src/routes/operator.test.js`: `buildStatus` with every
  input `null` gives the shape above with `null`s (not `0`s); with values, the numbers convert from
  base units (`hype: 2n * 10n ** 18n` → `hypeBalance: 2`); `failedLegs` maps step docs
  `{ cycle_id, name, detail: { error }, created_at }` to `{ cycleId, leg, error, at }`. Then an HTTP
  test (`app.listen(0)` + `fetch`, as `errors.test.js` does) of `createOperatorRouter` with stub
  `scheduler` (`triggerNow` returning `{ skipped: true, reason: 'cycle already running' }`) and
  `API_KEY` set: no key → 401; with `x-api-key` → `POST /run` answers 409 with the reason.

- [ ] **Step 2: Run** — `node --test src/routes/operator.test.js`. Expected: FAIL.

- [ ] **Step 3: Implement** — `src/routes/operator.js` (`GET /status` reads, in parallel and each
  failure-tolerant: the HYPE and MONTRA balances, the claimable amount (`claimableRaw`) and MONTRA's
  price; plus `cycle.lastFeeCheck()`, `repo.getUnfinishedCycles()`, `repo.getUnsettledSends()`,
  `repo.getFailedLegs()`, the loaded launch and its `trustProblems`). Then `bot.js`:

```js
'use strict';
const express = require('express');
const config = require('./src/config');
const db = require('./src/db');
const repo = require('./src/db/repository');
const { createChainContext } = require('./src/chain/context');
const { trustProblems } = require('./src/chain/launch');
const { createCycle } = require('./src/jobs/cycle');
const { createRewardScheduler } = require('./src/jobs/scheduler');
const { getQuotePrice } = require('./src/services/montra');
const { createOperatorRouter } = require('./src/routes/operator');

const log = (m) => console.log(`[moontra-bot] ${m}`);
const warn = (m) => console.warn(`[moontra-bot] ${m}`);

function buildApp(deps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());
  app.use('/', createOperatorRouter(deps));
  app.use((req, res) => res.status(404).json({ error: 'not found' }));
  // The operator API is local and keyed, so it says what went wrong.
  app.use((err, req, res, next) => res.status(500).json({ error: err.message })); // eslint-disable-line no-unused-vars
  return app;
}

async function main() {
  await db.connect();
  const wallet = config.wallet; // throws here, before anything runs, if live without a key
  const chain = createChainContext({ config, wallet, repo });
  const cycle = createCycle({ config, repo, chain, log, warn });
  const getPriceUsd = async () => (await getQuotePrice()).priceUsd;
  const scheduler = createRewardScheduler({ config, repo, cycle, chain, getPriceUsd, log, warn });

  if (config.tokenAddress) {
    const launch = await cycle.getLaunch();
    const problems = await trustProblems(chain, launch);
    if (problems.length) {
      for (const p of problems) warn(`trust check: ${p}`);
      if (!config.dryRun) throw new Error('refusing to start live: the launch failed its trust checks (above)');
    }
    const fee = await cycle.checkRecipient();
    if (!fee.ok) warn(`Moontra's creator fees go to ${fee.actual}, not this wallet ${fee.expected}: every cycle will refuse`);
    const resumed = await cycle.resumeUnfinished();
    if (resumed.length) log(`resumed ${resumed.length} unfinished cycle(s): ${resumed.map((c) => `${c.id} ${c.status}`).join(', ')}`);
  } else {
    warn('TOKEN_ADDRESS is blank — the bot idles until Moontra launches');
  }
  if (config.walletIsEphemeral) warn('no WALLET_PRIVATE_KEY: a random dry-run wallet is in use, and the recipient check will fail');
  if (!config.apiKey) warn('API_KEY is blank: the operator API on 127.0.0.1 is open to anything on this machine');

  const app = buildApp({ config, scheduler, cycle, chain, repo, getPriceUsd });
  const server = app.listen(config.botPort, '127.0.0.1', () => {
    log(`operator API on 127.0.0.1:${config.botPort} · ${config.dryRun ? 'DRY RUN' : 'LIVE'} · wallet ${wallet.address}`);
    scheduler.start();
  });
  const shutdown = async () => { scheduler.stop(); server.close(); await db.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((err) => { console.error(`[moontra-bot] ${err.message}`); process.exit(1); });
}

module.exports = { buildApp, main };
```

- [ ] **Step 4: Run** — `npm test`. Expected: all pass. Then a smoke run with no network
  dependency beyond Mongo: `DRY_RUN=true TOKEN_ADDRESS= node bot.js` must print the idle warning,
  listen on 127.0.0.1:3100 and answer `curl -s localhost:3100/status` (with `x-api-key` if set);
  stop it with Ctrl-C. (A local `mongod` is needed; if none is running, start one or skip the
  smoke run and say so in the report.)
- [ ] **Step 5: Commit** — `git add bot.js src/routes/operator.js src/routes/operator.test.js src/middleware && git commit -m "Run the bot: trust checks, resume what a crash left, then the schedule and a local operator API"`

---

### Task 11: The preflight, the keyless check, recovery, and the docs

**Files:**
- Create: `scripts/check.js`, `scripts/claimable.js`, `scripts/recover.js`, `scripts/preflight.js`,
  `scripts/preflight.test.js`, `ecosystem.config.js`, `README.md`, `DEPLOY.md`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `scripts/preflight.js`: `runChecks({ ctx, config, walletAddress, fetchQuotePrice, fetchTokenCard })` →
    `Promise<{ lines: { mark: '✓'|'✗'|'·', label, text }[], ok: boolean }>`. Read-only: it never
    calls `ctx.sender`. `ok` is false when any line is `✗`. Lines, in order:
    1. `mode` — `DRY RUN` or `LIVE` (`·`).
    2. `token` — `TOKEN_ADDRESS` (`✗` blank: "Moontra has not launched yet").
    3. `registry` — every registry address loads (`✓`) or the error (`✗`).
    4. `launch` — `loadLaunch` succeeds and `trustProblems` is empty (`✓`), else each problem (`✗`).
    5. `recipient` — `recipientOf` equals `walletAddress` (`✓`); differs (`✗`, names both);
       no key (`·`, "no WALLET_PRIVATE_KEY: cannot compare").
    6. `claimable` — the MONTRA amount, its USD, and the trigger verdict from `shouldFire` (`·`).
    7. `gas` — the wallet's HYPE against `GAS_RESERVE_HYPE` (`✓`/`✗`).
    8. `approvals` — MONTRA→LaunchRouter, MONTRA→Permit2, Permit2(MONTRA→Universal Router):
       present (`✓`) or "sent on the first cycle" (`·`).
    9. `burn quote` — `quoteExactIn` for 20% of the claimable (or 100 MONTRA if nothing is
       claimable) returns more than 0 (`✓`/`✗`).
    10. `gas route` — `quoteRoute` along `gasPath` for 10% (or 100 MONTRA) returns more than 0 (`✓`/`✗`).
    11. `montra api` — the token card and MONTRA's price load (`✓`), or the error (`✗`).
  - `scripts/check.js` (`npm run check`): builds a context with **no wallet** (`createChainContext({ config })`),
    takes `walletAddress` from `WALLET_PRIVATE_KEY` if one is set (`new Wallet(key).address`,
    never `config.wallet`), prints the lines, exits 1 if not `ok`. Sends nothing.
  - `scripts/claimable.js` (`node scripts/claimable.js [0xTOKEN] [--wallet 0xADDRESS]`): no key
    at all; prints the pool's fee recipient, what is claimable now in MONTRA and USD, and — with
    `--wallet` — whether that address is the recipient. Uses `TOKEN_ADDRESS` when no token is given.
  - `scripts/recover.js` (`node scripts/recover.js --cycle <id> --leg reward|burn|gas|dev [--confirm]`):
    a thin client of the running bot's operator API, never a second sender: without `--confirm`
    it reads `GET /status` and prints that cycle's failed legs and the wallet's MONTRA; with
    `--confirm` it sends `POST /recover { cycle, leg, confirm: true }` to
    `http://127.0.0.1:${config.botPort}` with `x-api-key: ${config.apiKey}` (when set) and prints
    the answer. It never touches `config.wallet` and never builds a sender. If the bot is not
    running it says so and exits 1.

- [ ] **Step 1: Write the failing test** — `scripts/preflight.test.js`, on `montraWorld` with fake
  `fetchQuotePrice`/`fetchTokenCard`:
  - a good world with `walletAddress` = the recipient → `ok: true`, and `recipient`, `launch`,
    `gas`, `burn quote`, `gas route` are `✓`;
  - a world whose recipient is `A.dead` → `ok: false`, the `recipient` line is `✗` and names both
    addresses;
  - `walletAddress: null` → the `recipient` line is `·` and `ok` does not depend on it;
  - the world's `attempts` and `sent` stay empty (nothing was sent).

- [ ] **Step 2: Run** — `node --test scripts`. Expected: FAIL.

- [ ] **Step 3: Implement** `scripts/preflight.js`, then the three thin CLIs around it and
  `cycle.retryLeg`. `ecosystem.config.js`: artificialneko-api's file with the apps named
  `moontra-api` (`server.js`) and `moontra-bot` (`bot.js`), same options and comment.

- [ ] **Step 4: Write `README.md`** for an operator who has never seen artificialneko-api. Sections:
  what it does (the cycle diagram from `src/jobs/cycle.js`'s header, with 70/20/10); two processes,
  one database (the table from the spec §1); the wallet and its risk (spec §7, the `updateRecipient`
  no-accept-step paragraph and what to do about it); when it pays (poll vs trigger, the three modes,
  the 1% parking rule, the send budget: 48 non-trade sends a day hourly); what holders see (spec §9);
  the API (spec §5 table and the `/stats` keys from Task 9); the operator API and scripts;
  recovery (`scripts/recover.js`, when a leg fails, and why a cycle can sit unfinished); config
  (the Task 2 table's most important keys); quick start (`npm install`, `cp .env.example .env`,
  `npm test`, `npm run check`, `npm start`, `npm run bot`); going live (spec §11, verbatim steps,
  including "the first live cycle only with the owner's go-ahead"); what was left out of
  artificialneko-api and why (spec §8). Cite Montra's docs by section name, not line number.
- [ ] **Step 5: Write `DEPLOY.md`** — port artificialneko-api's `DEPLOY.md` (Ubuntu 24.04, Node 22,
  MongoDB, two PM2 processes, nginx + Certbot for the API host) with the app names above, the
  database `moontra`, and these changes: funding is HYPE on Elysium deposited from a plain HyperEVM
  wallet (a deposit from an account with code is credited to a different address); the bot's
  wallet must be an EOA; TLS verification is never turned off; no pons, NVDA, ETH or Robinhood
  wording anywhere.
- [ ] **Step 6: Run** — `npm test` (all pass), then `npm run check` against the real chain (read
  only; with `TOKEN_ADDRESS` blank it must print the `token` `✗` line and exit 1 without a stack
  trace), then `node scripts/claimable.js 0x063f7cc5339f92a5fd7baf3d22233044fda1f327` (MONTRA's own
  pool: it must print MONTRA's recipient and a claimable figure).
- [ ] **Step 7: Commit** — `git add scripts ecosystem.config.js README.md DEPLOY.md && git commit -m "Add the read-only preflight, a keyless claimable check, leg recovery, and the docs"`

---

## Self-review notes (for the controller)

- Spec §2 steps 1-7 → Tasks 5-7. §2.1 order and failures → Task 7. §2.2 sending and carriage →
  Tasks 1, 5, 6. §2.3 interrupted cycle → Tasks 5 (`runStep`) and 7 (`resumeUnfinished`), plus
  Task 8 (`runGuarded`). §2.4 dry run → Tasks 5, 7. §3 trigger → Task 8. §4 chain facts → Tasks 4,
  6. §5 public API → Task 9. §6 operator API and scripts → Tasks 10, 11. §7 safety → Tasks 2, 7,
  10, 11. §8 dropped → nothing ported for them. §10 testing → every task. §11 going live → README.
- Recovery (`retryLeg`, `scripts/recover.js`) is not in the spec's text; it carries
  artificialneko-api's `scripts/recover.js` purpose over, because a failed holders' leg would
  otherwise leave the holders' 70% in the dev wallet with no tool to send it on.
