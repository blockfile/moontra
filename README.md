# Moontra rewards bot and stats API

Moontra is a token on Montra (montramarkets.xyz), which runs on the Elysium chain (chain id 99901).
Every Montra token earns creator fees in its quote token. Moontra is paired with **MONTRA**, so its
fees accrue in MONTRA. This repository holds two Node processes that put those fees to work and
publish the numbers:

- `bot.js` claims the dev wallet's creator fees on a schedule and splits them.
- `server.js` is the public stats API a website reads.

Nothing here has been tested against a live Moontra launch. Every chain read has been checked
against Montra's real contracts, but every send is covered by tests only: the first live cycle is
the test (see [Going live](#going-live)).

## What it does

Each cycle claims whatever the Moontra pool owes the dev wallet and splits it:

```
pre-checks          the pool still pays this wallet; enough HYPE for gas; something to claim
claim               LaunchHook.claim -> MONTRA in the wallet (amount read from the hook's log)
  reward  (50%)     MONTRA -> the Moontra token, distribute(): streamed to every holder over an hour
  buyback (40%)     MONTRA -> Moontra in its own pool, delivered to 0x...dEaD
  gas      (0%)     MONTRA -> KNTQ -> HYPE, kept for the bot's own gas (skipped while GAS_PCT is 0)
  dev  (remainder)  10%: forwarded to DEV_PAYOUT_ADDRESS, or left in the wallet

push (every few minutes, between cycles)
                    Moontra.pushRewards: what holders have earned from the stream, into their wallets
```

The split is `REWARD_PCT=50`, `BURN_PCT=40`, `GAS_PCT=0`; the dev cut is whatever is left (10% at
50/40/0). With no gas leg, nothing buys the bot's HYPE: fund the wallet by hand. Holders go first: their leg never swaps, so a bad price cannot block their payout. A
failed leg leaves its share in the wallet as MONTRA and the next leg still runs.

Burned Moontra is sent to `0x000000000000000000000000000000000000dEaD`, which Montra's token
excludes from rewards. The token's `totalSupply` does not drop; the burn shows in the ledger and in
`burnedPctOfSupply`.

## Two processes, one database

| Process | Does | Holds the key | Reachable |
| --- | --- | --- | --- |
| `server.js` (`npm start`) | the public stats API | no | nginx, then the site's API host |
| `bot.js` (`npm run bot`) | the scheduler, the cycle, the operator API | yes (`WALLET_PRIVATE_KEY`) | `127.0.0.1` only |

They share one MongoDB. The bot is the only writer; the API only reads. PM2 runs both in fork mode,
one instance each (`ecosystem.config.js`), and nginx and Certbot front the API (`DEPLOY.md`).

## The wallet and its risk

The dev wallet's private key sits in `.env` on the server and is read by `bot.js` only. That wallet
is the pool's only creator-fee recipient, so the key is the fee stream. Anyone who holds it can call
`updateRecipient` on Montra's hook and send every future creator fee to another address for good:
there is no accept step on the new recipient's side (see "Creator fees" in Montra's docs). An
alternative would have been a FeeSplitter contract that holds the holders' share out of a stolen
key's reach; the single-recipient route was chosen so the percentages stay adjustable.

What to do about it:

- `chmod 600 .env`, key-only SSH, and nothing else running on the box.
- The bot re-checks `LaunchHook.recipientOf(poolId)` on every poll and every cycle. `GET /status`
  reports `feeRecipientOk`; if it turns `false`, the pool is paying someone else, so treat the key as
  stolen and move whatever you still control.
- Keep only a little HYPE in the wallet, and top it up by hand: with `GAS_PCT=0` no cycle buys HYPE,
  and a cycle refuses to start below `GAS_RESERVE_HYPE`.
- Set `DEV_PAYOUT_ADDRESS` to a cold wallet, so the 10% dev cut does not pile up beside the key.
- The wallet must be a plain account (an EOA), because the bot signs every transaction itself with a plain key.

## When it pays

- **Poll** (`POLL_SCHEDULE`, default every minute) reads what `LaunchLens.creatorClaimable` says a
  claim would pay, prices it with MONTRA's USD from Montra's API (and HYPE's, in hype mode), and
  writes the fee gauge.
- **Trigger** (`TRIGGER_SCHEDULE`, default `* * * * *`, every minute) is the only time a cycle may
  start, and only if the claimable amount clears the threshold. The two defaults are the same
  string, so they run as one task: every minute's reading may fire a cycle. Set `TRIGGER_SCHEDULE`
  to something rarer (`0 * * * *` is hourly) to pay less often. `POST /run` on the operator API
  runs a cycle now, ignoring the trigger.

`TRIGGER_MODE` picks the threshold:

| Mode | Fires when |
| --- | --- |
| `accumulation` (default) | the claimable MONTRA is worth at least `CLAIM_EVERY_USD` ($20) at MONTRA's USD from Montra's `GET /api/config`; it holds while the price is unavailable. This is the cycle size the site states (its `CYCLE_THRESHOLD` of 20 USD) |
| `hype` | the claimable MONTRA is worth at least `CLAIM_EVERY_HYPE` (1) HYPE, at MONTRA's and HYPE's USD from one answer of Montra's API; it holds while either price is unavailable |
| `token` | at least `CLAIM_EVERY_TOKENS` (1,500) MONTRA is claimable; needs no price |
| `interval` | anything above zero has accrued |

Anything else in `TRIGGER_MODE` refuses to start. Changing `CLAIM_EVERY_USD` means changing the
site's `CYCLE_THRESHOLD` to match, or its copy no longer says when a cycle fires. $20 is a value,
not an amount: it was about 1,050 MONTRA on 29 Nov 2026 (MONTRA $0.019), and it moves with
MONTRA's price. The operator API's `GET /status` shows what the last tick used, under
`scheduler`: `lastClaimable`, `lastPriceUsd`, `lastClaimableUsd` and `lastTrigger.reason`.

**The stream.** Montra streams a distribution over 3,600 seconds. If new money arrives while an
earlier distribution is still streaming and is under 1% of what remains, Montra parks it for a
later distribution instead of adding it. The transfer still happened; the ledger row says
`parked`. A cycle starts at most once a minute, so with cycles of about $20 each, at most about
60 cycles' worth is still streaming and a new cycle stays above 1% of it. Only right after a much
larger cycle (after a long pause, say) can a small one be parked, and parked money goes out with a
later distribution.

**Send budget.** A cycle is about five sends and about 1M gas. Montra counts the claim and the two
swaps as other kinds of send; only the MONTRA transfers (the holders' and, with
`DEV_PAYOUT_ADDRESS` set, the dev cut's) and `distribute()` count against the limit of 600
non-trade sends a day per account: at most 3 a cycle, so 200 cycles a day. Every cycle needs $20
of fees, so that limit is only reached past about $4,000 of creator fees in a day; the bot has no
daily cap of its own, so above that, set `TRIGGER_SCHEDULE` rarer or raise `CLAIM_EVERY_USD`. An
account may send 10 a minute
and 1,500 a day, with 4 in flight (see "Sending transactions" in Montra's docs); the bot paces itself
under those (`SEND_PER_MIN`, `SEND_GAP_MS` and the rest).

## What holders see

The holders' 50% arrives in the Moontra token as a one-hour stream of MONTRA: every holder earns
by the second, pro rata, the team's wallets included. It reaches a wallet only when someone calls
the token's `pushRewards` for it, or the holder claims on Montra. Montra's keepers push once a
payout is worth about $0.40; the bot pushes sooner, so holders are paid, and the site's payout
board shows it, within minutes.

**The pusher** (`src/jobs/pusher.js`) runs once a minute, at :30, clear of the trigger tick at :00,
under the cycle's run flag, so it never sends beside a cycle, a resume or a recovery:

- It brings the holder index up to date: every address the token was sent to, from its Transfer
  logs since `HOLDERS_FROM_BLOCK` (blank: the launch block from Montra's API), with a cursor like the
  payout index's.
- It reads every holder's `earned()` and pushes everyone who holds at least `PUSH_MIN_HOLD`
  (100,000) MOONTRA, the site's minimum, and is owed anything, biggest first, `PUSH_BATCH` (300) a
  send, in one `pushRewards` call; past 300, the rest are paid on the next push. `PUSH_MIN_USD` above 0 (blank: 0) pushes only those owed that
  much at MONTRA's price, which spends less gas on small payouts. Only wallets with no code or an
  EIP-7702 delegation: the token pays those; a contract claims for itself.
- The minimum is the bot's, not the token's. Montra's token credits every holder pro rata and has
  no way to exclude one, so a holder under 100,000 still earns their (small) share; it waits in the
  token for them to claim on Montra, and the bot spends no gas on it. On 29 Nov 2026, 38 of the 39
  rewarded holders held 100,000 or more; the other held under 1 MOONTRA.
- At most every `PUSH_EVERY_MIN` (4) minutes and `PUSH_MAX_PER_DAY` (400) times in 24 h, counted
  from the ledger, so a restart keeps the pace. A push every 4 minutes all day is 360 sends, inside
  the 400: the budget never runs out before the day does. `pushRewards` counts against Montra's 600 non-trade
  sends a day, and the cycles need the rest.
- It pushes nothing while paused, while a cycle is unfinished or another send is held (its nonce is
  not ours to take), or, with a USD minimum set, without a price. An earlier push left on its way is settled first, exactly
  as a resume would. A dry run says what it would push and sends nothing.

The token pays the caller 0.25% of each push, so that much comes back to the wallet. Gas is the
wallet's: on 29 Nov 2026 (0.5 gwei) a push cost about 36,400 gas a holder (50,000 to 67,000 on
a holder's first push), about 0.000018 HYPE ($0.0011); 71 holders took 2.52M gas. With 71
holders paid every 4 minutes that is about $1.10 an hour while a stream runs, at most about $27
a day if streams run all day; nothing is spent while nobody is owed anything. Keep the wallet's
HYPE topped up (`/status`, `wallet.hypeBalance`), or raise `PUSH_EVERY_MIN` or set `PUSH_MIN_USD`
to spend less.

`PUSH_BATCH` stops at 300. Elysium runs a transaction on at most 20,000,000 gas (a simulated push
stopped at 646 wallets, 19.97M gas), and a send's gas limit is the estimate plus 30%: 300 holders,
a third of them new, is about 18M; 500 would be about 24M. If Montra ever refuses a push's gas
limit (`gas-limit` in the log), lower `PUSH_BATCH`. `PUSH_ENABLED=false` turns
it off and leaves pushing to Montra's keepers. There is still no airdrop and no disperser: the
MONTRA moves from the token to each holder, by the token's own accounting.

## The public API

`server.js` serves these at `/` and `/api`. A value that cannot be sourced is `null`, never `0`.
Only rows with a real transaction hash are served, so dry-run rows never appear.

| Route | Returns |
| --- | --- |
| `GET /token` | name, ticker, contract address, chain |
| `GET /stats` | see below |
| `GET /rewards?cursor&limit` | the distribution ledger, one row per reward leg, plus the meter |
| `GET /rewards/meter` | `{ accumulatedUsd, thresholdUsd, secondsUntilCheck, state }` |
| `GET /distribution` | `{ collectedUsd, thresholdUsd, status, lastDistributionId, lastDistributionAt, asOf }` |
| `GET /burns` | the burn ledger |
| `GET /fees` | the site's fee meter, in MONTRA: `{ collected, threshold, cycles, totalCollected, lastCycleAt, … }` |
| `GET /distributions?page&limit&wallet` | every payout that reached a holder's wallet: `{ items, total, page, limit }` |
| `GET /health` | `{ ok, uptimeSec }` |

`/stats` carries `marketCap`, `holders`, `priceUsd`, `liquidityUsd` (always `null`: Montra's API
gives no USD liquidity), `totalDistributed` (MONTRA paid to holders) and `totalDistributedUsd`,
`totalRewarded`, `totalRewardedUsd`, `totalBurned`, `totalBurnedUsd`,
`burnedPctOfSupply`, `feesEarned`, `claimable`, `claimableUsd`, `claimTrigger`, `claimProgressPct`,
`claimableAsOf`, `symbol`, `rewardSymbol` (what holders are paid in) and `tokenAddress`.

`/rewards` rows are distributions, not per-holder transfers, because Montra streams to holders.
Transaction links use `EXPLORER_TX_BASE`; blank means `txUrl: null`.

`/fees` is the gauge the bot writes on every poll: `collected` is what a claim would pay now and
`threshold` what fires a cycle, both in the unit `symbol` names. In accumulation mode that is
USD: the claimable MONTRA at the last tick's price, against `CLAIM_EVERY_USD`, so the site's bar
fills to $20. In hype mode it is HYPE, against `CLAIM_EVERY_HYPE`. In both, `totalCollected`
prices what was claimed at today's rate. In token and interval modes it is MONTRA
(`CLAIM_EVERY_TOKENS` in token mode, `CLAIM_EVERY_USD` at MONTRA's price in interval mode). `cycles` counts live cycles that paid
holders, and `totalCollected` is what has been claimed plus what waits to be. Before the bot's
first reading it answers `503`.

`/distributions` is where the streams land. The token emits `RewardsPushed(holder, by, amount,
bounty)` when the bot or a keeper pays a holder (`amount` is what reached the wallet, net of the
pusher's 0.25%) and `RewardsClaimed(holder, amount)` when a holder claims. `bot.js` reads those logs from
the token every `PAYOUTS_SYNC_MS` (a minute), up to 12 blocks behind the head, 10,000 blocks a
query, into the `payouts` collection: one row per log, written before the index's cursor moves,
so a range read twice stores nothing new. Each item is `{ id, wallet, amount, timestamp, txHash,
type, block, txUrl }`: `amount` is a decimal string at full precision, `type` is `push` or
`claim`, and `id` (`txHash:logIndex`) is unique where `txHash` is not, since one keeper batch pays
many holders in one transaction. `page` is 1-based (`limit` 8 by default, up to 50) and `wallet`
matches any part of an address, case-insensitively.

The index begins at the head the first time the bot runs with `TOKEN_ADDRESS` set, which is
enough when the bot runs from before the first payout (the going-live order below). Set
`PAYOUTS_FROM_BLOCK` to backfill from an earlier block: a block before where the index began
reads again from there.

## The operator API and scripts

`bot.js` listens on `127.0.0.1:BOT_PORT` (default 3100). Every route needs the header `x-api-key`
when `API_KEY` is set. Never proxy this port.

| Route | Does |
| --- | --- |
| `GET /status` | `feeRecipientOk`, claimable MONTRA and USD, wallet HYPE and MONTRA, `lastCycle`, `failedLegs`, `unfinishedCycles`, `unsettledSends`, scheduler state |
| `POST /run` | one cycle now (409 while one runs) |
| `POST /pause`, `POST /resume` | stop and restart payouts; while paused the gauge and the recipient check still run every poll, but nothing fires or resumes |
| `POST /recover` | retry one failed leg: `{ "cycle": 12, "leg": "reward", "confirm": true }` |

Scripts (all read-only except `recover.js --confirm`, which asks the running bot to send):

- `npm run check` is the preflight: it reads the chain and Montra's API and prints a line per
  condition, marked `✓` (fine), `✗` (blocks going live) or `·` (information). It sends nothing and
  exits 1 if any line is `✗`. The lines are `mode`, `token`, `registry`, `launch` (the trust
  checks), `recipient`, `claimable` (with the trigger verdict), `gas`, `approvals`, `burn quote`,
  `gas route` and `montra api`. With no `WALLET_PRIVATE_KEY` it still runs: the recipient, gas and
  approvals lines say they cannot compare.
- `node scripts/claimable.js [0xTOKEN] [--wallet 0xADDRESS]` needs no key at all. It prints the
  pool's fee recipient, what is claimable now in MONTRA and USD, and, with `--wallet`, whether that
  address is the recipient. It uses `TOKEN_ADDRESS` when no token is given.
- `node scripts/recover.js --cycle <id> --leg reward|burn|gas|dev [--confirm]`: see below.

## Recovery

If a leg fails (a swap that reverted, a quote that came back empty), its share stays in the wallet as
MONTRA. Later cycles split only their own claim, so nothing sends it on by itself. `GET /status`
lists the failed legs under `failedLegs`: each leg whose latest attempt failed, newest first (the
latest 20), so a leg a recovery has paid drops off the list. When the leg you ask about is not
listed, `recover.js` says so and that `--confirm` lets the bot decide; the bot refuses a leg that
did not fail.

```
node scripts/recover.js --cycle 12 --leg reward             # shows cycle 12's failed legs and the wallet's MONTRA
node scripts/recover.js --cycle 12 --leg reward --confirm   # re-runs that leg with the share it recorded
```

`recover.js` is only a client of the running bot's operator API. It never reads the key, builds a
sender or opens the database; the retry runs inside `bot.js`, and never while a cycle is running
(the bot answers 409). Start `bot.js` first, with `DRY_RUN=false`: recovery sends real transactions
and refuses in dry run. It refuses a leg that did not fail, and a cycle whose share the wallet no
longer holds. It also refuses while any other cycle is unfinished or any other send may still be on
its way (`another send may still be on its way (cycle 14 buyback/swap); wait for it to settle`): a
retry signed beside a held send could take that send's nonce.

If a retry's send may have gone out, no new cycle starts until it settles (`a recovery's send may
have gone out (cycle 12 buyback/swap#2); run the same recovery again to settle it`). The bot settles
such a send by itself on every tick, the way it settles a held cycle's send (a receipt, the
two-phase drop below, or the identical bytes re-sent), and records nothing else; the hold clears
once nothing is unsettled. Run the same recovery again to record the leg: for a send that already
landed it sends nothing new.

A leg also settles its own approvals first: when a resumed leg finds an approval still on its way,
it settles it before any quote, gas ceiling or zero-quote check can stop the leg, so an approval is
never left behind.

## A cycle is held

A cycle can sit unfinished, with status `running`. That means a send may have gone out and the bot
could not tell. It does not fail the cycle, because the money may have moved, and no new cycle
starts while it is held. `GET /status` shows it:

- `unfinishedCycles`: the ids of the cycles still `running`;
- `unsettledSends`: how many sends are signed or sent with no receipt yet;
- `lastCycle`: `{ id, status, note, error, finished_at }`, where `note` says what it is waiting on
  (the hash of the send, or why it stopped).

**It settles by itself.** On every poll tick (every minute with the default `POLL_SCHEDULE`),
whether or not the trigger would fire, and at start, the bot settles the held send (a receipt, or
the identical signed bytes re-sent, never re-signed) and resumes the cycle from its first leg that
is not finished. A cycle that stays held records a repeated error once, not once a tick. Pausing
stops this too; resume to let it settle.

**A dropped send is rebuilt, in two phases.** Held bytes can never land once another transaction
has used their nonce. But Montra's RPC answers each read from one of several nodes, which can be a
block apart, so one reading can mistake a landed send for a lost one. The bot therefore decides in
two phases:

- **Suspicion.** The account's mined nonce count is past the held send's nonce, and then (read
  after the count) the node has neither a receipt nor the transaction itself. The send row gets a
  `drop_suspect` mark (`{ at, count, hash }`), keeps its status, and the cycle stays held.
- **Confirmation.** On a tick at least 60 seconds later, the same three reads say the same. Only
  then does the bot record the send `dropped` (with a note naming the old hash) and build that step
  afresh at a new nonce. A dropped send moved nothing.

A receipt, or a node that knows the transaction (pending or mined), clears the suspicion at any
point, and the bytes are settled or re-sent as they are. A read that fails is no verdict: the cycle
stays held and the next tick tries again. A swap rebuilt after a drop is quoted again and never
built at a quote of 0.

**The claim mined but its amount could not be read.** The note then says `the claim mined but its
amount could not be read from the hook's log (0x…); an operator must resolve cycle N`. The bot will
not guess the amount, because it never splits MONTRA the wallet already held, so this one waits for
you, holding every new cycle. Look the claim's hash up on chain and compare the hook's
`CreatorFeesClaimed(poolId, to, amount)` log with what the cycle recorded. Only an operator resolves
it, by hand in the database. Edit nothing without a backup first (`mongodump`): either record the
amount the log shows as the cycle's `claim` step (`status: 'ok'`, `detail.claimedRaw` in base units
and `detail.quoteClaimed` in whole MONTRA), so the next tick splits exactly that, or, if the claim
paid this wallet nothing, finish the cycle as `failed`.

## One bot at a time

Only one `bot.js` may run against a database and wallet: a second would resume the first one's
running cycle and race it for the wallet's nonces. The bot takes a lock in MongoDB (`state`
collection, `_id: 'bot-lock'`, holding its host, pid and expiry) right after it connects.

**At start, a lock held by another bot is watched, not refused at once.** The bot logs once and
checks the lock every 10 seconds until 15 seconds past its expiry:

- if the holder renews it meanwhile, it is a live bot, and this one refuses to start:
  `another moontra bot holds the lock (host h, pid p) until t; stop it first`;
- if nobody renews it, it is a dead bot's lock (a crash, a `kill -9`), and this one takes it over.

So after a crash the restarted bot waits out the stale lock, at most about 3 minutes, instead of
exiting into pm2's restart limit, and its operator port opens once it has the lock.

**The lease** lasts 3 minutes. The bot renews it every 60 seconds on its own timer, and on every
scheduler tick, so it never depends on `POLL_SCHEDULE`. If a bot ever finds its lock taken by
another, it stops its schedule, logs `LOCK LOST`, and refuses every send (`POST /run`, recovery,
every tick) until it is restarted.

**A shutdown** (`SIGINT`/`SIGTERM`, as `pm2 restart` sends) works in this order:

1. Nothing new may start: ticks, `POST /run` and recovery refuse, and the renewal timer stops, so
   nothing can renew or re-create the lock.
2. The operator port closes.
3. The bot waits up to 60 seconds for a run in progress.
4. It releases the lock last, then exits.

`ecosystem.config.js` gives pm2 a matching `kill_timeout`.

**Keep the clocks in sync.** Every bot judges the lease's expiry by its own clock, so the hosts must
keep their clocks synced (NTP; `timedatectl` shows `System clock synchronized: yes`). A host whose
clock runs minutes fast could see a live lock as expired.

## Configuration

`cp .env.example .env`; every key has a default or a comment there. A blank key takes its default,
but a key that is set and cannot be read stops the process at start: a switch must be one of
`1/true/yes/on` or `0/false/no/off` (`DRY_RUN=ture` refuses rather than running live), and a number
must be a number (`SLIPPAGE_PCT=0.5%` refuses). The ones that matter:

| Key | Default | Meaning |
| --- | --- | --- |
| `TOKEN_ADDRESS` | blank | Moontra's address, set after the launch. Blank: the bot idles |
| `WALLET_PRIVATE_KEY` | blank | the dev wallet; `bot.js` only |
| `DRY_RUN` | `true` | simulate every send; nothing is broadcast |
| `REWARD_PCT` / `BURN_PCT` / `GAS_PCT` | 50 / 40 / 0 | the split; the remainder (10%) is the dev cut |
| `DEV_PAYOUT_ADDRESS` | blank | where the dev cut goes; blank keeps it in the wallet |
| `TRIGGER_MODE` | `accumulation` | `accumulation`, `hype`, `token` or `interval` |
| `TRIGGER_SCHEDULE` / `POLL_SCHEDULE` | `* * * * *` / `* * * * *` | when a cycle may start / how often the chain is read |
| `CLAIM_EVERY_USD` | 20 | the threshold in accumulation mode, in USD; must be above 0 |
| `CLAIM_EVERY_HYPE` / `CLAIM_EVERY_TOKENS` | 1 / 1500 | the thresholds (hype / token) |
| `PAYOUTS_FROM_BLOCK` / `PAYOUTS_SYNC_MS` | blank / 60000 | where the payout index begins (blank: the head) / how often it reads |
| `PUSH_ENABLED` | true | push holders' earned MONTRA into their wallets (false: leave it to Montra's keepers) |
| `PUSH_EVERY_MIN` / `PUSH_MAX_PER_DAY` | 4 / 400 | at most one push this often / this many in 24 h (1 to 540) |
| `PUSH_MIN_USD` / `PUSH_BATCH` | 0 / 300 | 0: every holder owed anything is pushed; above 0, only those owed this many USD / holders per push (1 to 300: Elysium's 20M gas a transaction) |
| `PUSH_MIN_HOLD` | 100000 | only wallets holding this many MOONTRA are pushed (the site's MIN_HOLD); 0 pushes any holder |
| `HOLDERS_FROM_BLOCK` | blank | where the holder index begins (blank: the launch block from Montra's API) |
| `SLIPPAGE_PCT` | 5 | maximum slippage on both swaps |
| `GAS_RESERVE_HYPE` | 0.01 | a cycle refuses below this much HYPE in the wallet |
| `GAS_CEILING_HYPE` | 0 | skip the gas leg at or above this much HYPE; 0 means always swap |
| `GAS_POOL_FEE` / `GAS_POOL_TICK_SPACING` | 3000 / 60 | the plain KNTQ/HYPE pool |
| `RPC_URL` / `SEND_RPC_URL` | `https://rpc.montramarkets.xyz` | reads / sends |
| `MONTRA_API` | `https://api.montramarkets.xyz` | market data |
| `PORT` / `BOT_PORT` | 3000 / 3100 | the public API / the operator API |
| `API_KEY` | blank | guards the operator API; blank leaves it open to the machine |
| `CORS_ORIGINS` | localhost | origins allowed to call the public API |
| `MONGODB_URI` / `MONGODB_DB` | local / `moontra` | the database |

Contract addresses are not config: they come from Montra's registry
(`0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7`) when the process starts. Only the registry, MONTRA
and the dead address are written into the code's defaults.

## Quick start

```bash
npm install
cp .env.example .env     # then edit it
npm test                 # no network, no key
npm run check            # read-only preflight
npm start                # the public API
npm run bot              # the scheduler and the operator API (a second terminal)
```

Montra's RPC sends only Montra's own transactions (see "Sending transactions" in Montra's docs).
TLS verification is never turned off anywhere in this code.

## Going live

1. Launch Moontra on Montra **paired with MONTRA**, from the dev wallet, with the creator fees paid
   to that wallet (the default single recipient).
2. Set `TOKEN_ADDRESS` and `WALLET_PRIVATE_KEY`; keep `DRY_RUN=true`.
3. Fund the wallet with a little HYPE on Elysium.
4. `npm run check`: every line `✓`, including the recipient.
5. Watch a dry-run cycle (`POST /run`).
6. With the operator's go-ahead, set `DRY_RUN=false` and watch the first live cycle: it is the test
   that Montra's RPC carries each send. The first live cycle only runs with the owner's go-ahead.

Before the key is on the server at all, `node scripts/claimable.js 0xTOKEN --wallet 0xYOURWALLET`
tells you whether the launch pays the address you think it does.

## What was left out of artificialneko-api, and why

This repository has the same shape as `artificialneko-api` (two processes, MongoDB, a cron scheduler,
the same public routes) but almost none of its chain code.

| Left out | Why |
| --- | --- |
| Airdrop, disperser contracts and their deploy scripts | Montra's token streams to holders itself, and Montra's RPC refuses our own contracts. |
| Holder minimums, reward caps, clusters, excludes | Only needed for an airdrop of our own. Every holder earns pro rata; the holder index here only finds who to push. |
| The escrow sweep, bonding-curve code, the swap helper contract, the old gas swap, the code-hash guard | Replaced by Montra's `claim`, `LaunchRouter.swapExactIn`, the Universal Router gas route and the registry checks. |
| DexScreener | Montra's API provides the token card. |
| Stats keys named after the old quote and chain | Served as `claimable`, `claimableUsd`, `claimTrigger` and `rewardSymbol`. |

## Not here

A per-holder earnings route (what a wallet is owed; the payout feed lists only what has reached
wallets), the website itself, a
FeeSplitter route, launching the token (Montra's site does that), and any indirect or edge-hiding
transfer.
