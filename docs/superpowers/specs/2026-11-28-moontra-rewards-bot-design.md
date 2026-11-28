# Moontra rewards bot and stats API

**Date:** 2026-11-28
**Status:** approved by the operator ("Pair with MONTRA", "Dev wallet gets 100%", "yes go build it now")

## Why

Moontra is a token that will launch on Montra (montramarkets.xyz, Elysium, chain 99901). Its
creator fees should flow back to its holders and into its own buyback, the way
`artificialneko-api` does for NEKO on pons. This repo is that bot and the stats API a site reads,
rebuilt for Montra. Almost no chain code carries over: Montra's contracts, its RPC and its rules
for sending are different. The research behind every Montra fact here is in
`D:\projects\montra\research\fee-claim\` (README and findings), checked read-only on 2026-11-27;
`docs NNNN` below means line NNNN of `D:\projects\montra\docs\montra\llms-full.txt`.

## Decisions

| Question | Decision |
| --- | --- |
| Quote Moontra launches against | **MONTRA** `0x063f7cc5339f92a5fd7baf3d22233044fda1f327`, a listed quote (18 decimals). Fees accrue in MONTRA, the reward asset. |
| Fee route | **The dev wallet is the only creator-fee recipient** (100%). The bot signs with that wallet. |
| Split of each claim | **70% holders · 20% buyback-burn · 10% gas**, each a setting (`REWARD_PCT`, `BURN_PCT`, `GAS_PCT`). The remainder is a dev cut (0 at 70/20/10). |
| How holders are paid | **Montra's own stream.** The 70% is sent to the Moontra token and `distribute()` is called; the token streams it to every holder over 3,600 s (docs 1463). No airdrop, no disperser, no holder index. |
| Burn | Buy Moontra with MONTRA and send it to `0x000000000000000000000000000000000000dEaD` (excluded from rewards, docs 1464). `totalSupply` does not drop. |
| Gas | Sell the 10% MONTRA for HYPE: MONTRA → KNTQ in MONTRA's own Montra pool, KNTQ → HYPE in a plain v4 pool, through the Universal Router. |
| Architecture | `artificialneko-api`'s shape (two processes, MongoDB, cron scheduler, the same public routes) with `montra-launcher`'s tested Montra transport copied in. |

The operator was offered a FeeSplitter route [HOLDERS 70%, dev 30%] that would keep the holders'
share out of reach of a stolen key, and chose the single-recipient route so the percentages stay
adjustable. The consequence is written down under Safety.

## 1. Processes

Two processes share one MongoDB, as in `artificialneko-api`:

| Process | Does | Holds the key | Reachable |
| --- | --- | --- | --- |
| `server.js` (`npm start`) | the public stats API | **no** | nginx → the site's API host |
| `bot.js` (`npm run bot`) | the scheduler, the cycle, the operator API | **yes** (`WALLET_PRIVATE_KEY`) | `127.0.0.1` only |

PM2 runs both in fork mode with one instance each (`ecosystem.config.js`); nginx and Certbot front
the API (`DEPLOY.md`). The bot is the only writer of the ledger; the API only reads it.

## 2. The cycle

One cycle, run when the trigger fires or on `POST /run`:

1. **Pre-checks.** Each failure ends the cycle before anything is sent, and is recorded:
   - `LaunchHook.recipientOf(poolId)` equals the wallet (else `feeRecipientOk = false`, and the
     cycle refuses: nothing it could claim);
   - the wallet's HYPE balance is at least `GAS_RESERVE_HYPE`;
   - no earlier cycle is unfinished (see 2.3).
2. **Claim.** `LaunchHook.claim(poolId, wallet)`. The claimed amount is read from the
   transaction's `CreatorFeesClaimed(poolId, to, amount)` log, emitted by the hook, never from a
   balance change: MONTRA the dev wallet already holds is never split. A claim of zero ends the
   cycle as `empty`.
3. **Split** with a pure `splitClaim(amount, pcts)` in base units (BigInt). The legs re-add to
   the claim exactly; the dev cut is the remainder.
4. **Reward leg (70%).** `MONTRA.transfer(moontraToken, reward)` then `moontraToken.distribute()`.
   The `RewardsDistributed(received, streaming, periodFinish)` log is recorded. If the new money is
   under 1% of what is still streaming, Montra parks it for a later distribution (docs 1463): the
   transfer still happened, and the row says `parked`.
5. **Burn leg (20%).** Quote with `LaunchRouter.quoteExactIn` on Moontra's pool key, then
   `LaunchRouter.swapExactIn({key, zeroForOne, amountIn, minAmountOut, recipient: 0x…dEaD,
   deadline})` with `minAmountOut = quote × (1 − SLIPPAGE_PCT)`. Needs a one-time
   `MONTRA.approve(LaunchRouter)`. The Moontra bought is read from the swap's ERC-20 `Transfer`
   to `0x…dEaD`.
6. **Gas leg (10%).** If the wallet's HYPE is at or above `GAS_CEILING_HYPE` (0 = never), the leg
   is `skipped` and the 10% stays as MONTRA. Otherwise quote the route with the V4Quoter's
   `quoteExactInput`, then Universal Router `execute("0x10", [V4_SWAP], deadline)` with actions
   `SWAP_EXACT_IN, SETTLE_ALL, TAKE_ALL` (`0x070c0f`), `currencyIn = MONTRA`, path
   `[{KNTQ, MONTRA pool's fee/tickSpacing/hook}, {HYPE, GAS_POOL_FEE, GAS_POOL_TICK_SPACING,
   hooks 0}]`, `minHopPriceX36: []` (docs 636, 654, 744-758). Needs `MONTRA.approve(Permit2)`
   once and a `Permit2.approve(MONTRA, universalRouter, amount, expiration)` renewed when short or
   expiring (docs 677-700).
7. **Dev leg (remainder).** Sent to `DEV_PAYOUT_ADDRESS` if one is set; otherwise it stays in the
   wallet. Zero at 70/20/10.

### 2.1 Order and failures

Holders first, then the two swaps, then the dev cut. The reward leg never swaps, so a bad price
cannot block a holder payout. Each leg records `ok`, `skipped` or `failed` with its hashes and
amounts. A failed leg leaves its share in the wallet as MONTRA and is not retried by later cycles,
which split only their own claim; `GET /status` shows failed legs. A thrown leg fails the cycle
without crashing the process.

### 2.2 Sending

Every transaction goes through the copied `montra-launcher` sender: type 2, tip 0 (never ethers'
1 gwei fallback), an explicit gas limit from `eth_estimateGas` plus a margin, one send at a time
per account with a local nonce, Montra's refusals handled by code (`data.montra`: wait, use
`next`, reconcile before resending, never resend on `nonce-pending`), and the signed bytes
persisted before they leave. Approvals are checked by reading allowances and sent only when
needed.

What Montra's RPC carries, per the docs (docs 2164-2171), and the leg that relies on it:

| Send | Carried as | Leg |
| --- | --- | --- |
| `LaunchHook.claim` | a call to a hook the registry names | claim |
| `MONTRA.transfer`, `MONTRA.approve` | calls to a Montra token | reward, approvals |
| `Moontra.distribute()` | a call to a Montra token | reward |
| `LaunchRouter.swapExactIn` on a pool keyed by Montra's hook | LaunchRouter | burn |
| `UniversalRouter.execute` through MONTRA's pool and a hookless pool, naming only HYPE, KNTQ, MONTRA | Universal Router | gas |
| `Permit2.approve(MONTRA, universalRouter, …)` | Permit2 | approvals |
| a plain HYPE or MONTRA transfer | plain HYPE / a Montra token | dev |

None of these has been sent yet; the first live cycle is the test (see Going live).

### 2.3 An interrupted cycle

The cycle document records each step as it completes, and each send records its signed bytes
before broadcast. On start, the bot first settles any send left `signed` or `sent` (a receipt, or
the identical bytes re-sent through `resend`, never re-signed), then resumes an unfinished cycle
from its first leg that is not `ok`, `skipped` or `failed`, with the amounts it recorded. The
scheduler does not start a new cycle while one is unfinished.

### 2.4 DRY_RUN

`DRY_RUN=true` is the default. The claim is an `eth_call` from the wallet (it returns what a claim
would pay); the split, quotes and the transactions' bytes are built; nothing is broadcast. Dry-run
rows are marked and the public API never serves them.

## 3. When it pays

- **Poll** (`POLL_SCHEDULE`, default every minute): read `LaunchLens.creatorClaimable(hook,
  poolId)` (exactly what `claim` would pay, research C1), price it with MONTRA's USD from
  `GET /api/config` (`quotes[].usd`), and write the fee gauge. Never pays.
- **Trigger** (`TRIGGER_SCHEDULE`, default `0 * * * *`, hourly to match the 3,600 s stream and to
  keep each distribution above the 1% parking rule): a cycle runs only if the claimable amount
  clears the threshold.
- **Modes** (`TRIGGER_MODE`): `accumulation` (claimable worth at least `CLAIM_EVERY_USD`; holds if
  the price is unavailable), `token` (at least `CLAIM_EVERY_TOKENS` MONTRA), `interval` (whatever
  has accrued, above zero).
- Both schedules equal collapse into one task, as in `artificialneko-api`.

Budget: a cycle is about five sends and about 1M gas (about 0.0005 HYPE at 0.5 gwei). Montra's
lanes (docs 2194-2214): the claim is "money leaving", the two swaps are trades (the Universal
Router one counts as 2 sends), the MONTRA transfer is "a token's own moves" and `distribute()` is
"dividing fees". Only those last two count against the 600 non-trade sends a day per account:
hourly that is 48 a day. An account may send 10 a minute and 1,500 a day, 4 in flight.

## 4. Chain facts the code relies on

- **Addresses come from Montra's registry** `0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7`
  (`get(bytes32 name)`: factory, lens, router, poolManager, quoteRegistry, universalRouter,
  permit2, quoter; `hooks()`), read at start. No contract address is a hard-coded default except
  the registry and MONTRA.
- **Trust checks at start** (fatal): `LaunchLens.tokenView(MOONTRA)` succeeds (it is a Montra
  launch), `registry.isKnownHook(key.hooks)`, the pool's quote is MONTRA, and
  `QuoteRegistry.get(MONTRA).enabled`. The same reads for MONTRA's own pool give the gas route's
  first hop.
- **poolId** from `LaunchToken.poolId()`; the pool key and `quoteIsCurrency0` from
  `tokenView(token).key` / `.config.quoteIsCurrency0`. Buying Moontra with MONTRA is
  `zeroForOne = quoteIsCurrency0`.
- **The plain KNTQ/HYPE pool** defaults to fee 3000, tick spacing 60, no hook (quoted read-only on
  2026-11-28 at block 12,214,722: 1,000 MONTRA → 0.259 HYPE through it). Configurable.
- **Endpoints:** reads and sends `https://rpc.montramarkets.xyz` (`RPC_URL`); market data
  `https://api.montramarkets.xyz` (`MONTRA_API_URL`). TLS verification is never turned off.

## 5. Public API (`server.js`)

The same routes and shapes as `artificialneko-api`, mounted at `/` and `/api`, so a site built
like artificialneko.com reads it unchanged. A value that cannot be sourced is `null`, never `0`.

| Route | Returns | Source on Montra |
| --- | --- | --- |
| `GET /token` | name, ticker, contract address, chain | config + chain |
| `GET /stats` | `marketCap`, `holders`, `priceUsd`, `liquidityUsd`, `totalRewarded`, `totalRewardedUsd`, `totalBurned`, `totalBurnedUsd`, `burnedPctOfSupply`, `feesEarned` | Montra's card `GET /api/tokens/{token}`: `marketCapUsd`, `holders`, `priceUsd`, `stats.creatorFees + stats.harvestedQuote`; the ledger for rewarded and burned; `liquidityUsd` is `null` (no USD figure) |
| `GET /rewards?cursor&limit` | the distribution ledger: one row per reward leg | ledger |
| `GET /rewards/meter` | `{ accumulatedUsd, thresholdUsd, secondsUntilCheck, state }` | gauge |
| `GET /distribution` | `{ collectedUsd, thresholdUsd, status, lastDistributionId, lastDistributionAt, asOf }` | gauge |
| `GET /burns` | the burn ledger | ledger |
| `GET /health` | `{ ok, uptimeSec }` | process |

`/rewards` rows are distributions, not per-holder transfers, because Montra streams to holders.
Transaction links use `EXPLORER_TX_BASE`; blank means `txUrl: null` (no Elysium explorer is
known). Only rows with a real transaction hash are served.

## 6. Operator API (`bot.js`, 127.0.0.1, `x-api-key`) and scripts

| Route | Does |
| --- | --- |
| `GET /status` | `feeRecipientOk`, claimable MONTRA and USD, wallet HYPE and MONTRA, the last cycle and its failed legs, scheduler state |
| `POST /run` | one cycle now (409 while one runs) |
| `POST /pause`, `POST /resume` | stop and restart the schedule |

- `npm run check`: a read-only preflight (registry, trust checks, recipient verdict, claimable
  against the threshold, gas, allowances, the gas route's quote). Sends nothing.
- `node scripts/claimable.js 0xTOKEN`: the same claimable and recipient answer with no key at all.
- `node scripts/recover.js --cycle <id> --leg reward|burn|gas|dev [--confirm]`: re-runs one failed
  leg of a finished cycle with the share it recorded (added in planning: without it a failed
  holders' leg would leave the 70% in the dev wallet with no tool to send it on).

`/stats` keeps artificialneko-api's keys except the NVDA- and pons-named ones (`nvdaClaimable`,
`nvdaClaimableUsd`, `nvdaClaimTrigger`, `nvdaRewarded`, `ketDistributed`, `sweeps`,
`pendingSweepUsd`); the claimable figures are served as `claimable`, `claimableUsd`,
`claimTrigger`, and `rewardSymbol` says what holders are paid in.

## 7. Safety

- **The key is the fee stream.** The dev wallet's key sits in `.env` on the server, read by
  `bot.js` only. Whoever holds it can call `updateRecipient` and send the whole fee stream
  elsewhere for good: there is no accept step (docs 1457-1459). So: `chmod 600 .env`, key-only SSH,
  nothing else on the box, and `feeRecipientOk` re-checked every poll and every cycle, so a theft
  shows within a minute rather than as revenue quietly stopping.
- `DRY_RUN=true` by default everywhere. The first live cycle runs only on the operator's go-ahead.
- Addresses from the registry; trust checks fatal at start.
- Slippage limits on both swaps; no swap without a fresh quote.
- The send layer never signs different bytes after a send that may have gone out.
- Funding: HYPE reaches Elysium from a plain HyperEVM wallet (a deposit from an account with code
  is credited elsewhere, docs 114). The bot's sender is an EOA (docs 2236).

## 8. Dropped from `artificialneko-api`, and why

| Dropped | Why |
| --- | --- |
| Airdrop, `TokenDisperser*.sol`, disperser deploy scripts | Montra's token streams to holders; the RPC refuses our own contracts (`scope`). |
| Holder index, Blockscout holders, `MIN_HOLD`, `REWARD_CAP_PCT`, clusters, excludes | Only needed for our own airdrop. Every holder earns pro rata, a team wallet included. |
| pons escrow, sweep, bonding curve, `V4Buyer`, pons Permit2 router, NVDA→ETH v3 gas swap, Robinhood code-hash guard | Replaced by `claim`, `LaunchRouter.swapExactIn`, the Universal Router route and the registry checks. |
| DexScreener | Montra's API card. |

## 9. What holders see

The 70% arrives as a one-hour MONTRA stream. Montra's keepers push it to ordinary wallets (no code,
or an EIP-7702 delegation) once a payout is worth about $0.40, for 0.25% (docs 1465); contracts and
small holders claim it themselves on Montra. The bot does not push.

## 10. Testing

- `node --test`, no network. A fake JSON-RPC (method → handler) for every chain module, a fake
  `fetch` for Montra's API, and `mongodb-memory-server` for the repository and the routes.
- The legs' invariant (`splitClaim` re-adds to the claim), each leg's calldata against the ABI and
  the docs' encoding, the claim amount taken from the log and not a balance, the recipient check
  refusing, the reserve refusing, a failed leg not blocking later legs, the resume of an
  interrupted cycle, DRY_RUN broadcasting nothing, and every public route's shape including
  `null`s and the exclusion of dry-run rows.
- The copied transport keeps its own tests.

## 11. Going live

1. Launch Moontra on Montra **paired with MONTRA**, from the dev wallet, with the creator fees paid
   to that wallet (the default single recipient).
2. Set `TOKEN_ADDRESS` and `WALLET_PRIVATE_KEY`; keep `DRY_RUN=true`.
3. Fund the wallet with a little HYPE on Elysium.
4. `npm run check`: every line ✓, including the recipient.
5. Watch a dry-run cycle (`POST /run`).
6. With the operator's go-ahead, set `DRY_RUN=false` and watch the first live cycle: it is the test
   that Montra's RPC carries each send in 2.2.

## 12. Not in this spec

Pushing rewards to holders (`pushRewards`), a holder index or per-holder earnings route (Montra's
API answers `/api/tokens/{token}/rewards/{wallet}`), the site itself, a FeeSplitter route, launching
the token (montra-launcher or Montra's site does that), any indirect or edge-hiding transfer.
