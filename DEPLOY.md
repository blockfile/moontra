# Deploying Moontra to Ubuntu 24.04

API host: **https://api.example.com** (replace `api.example.com` with your own host everywhere below).

Two PM2 processes over one MongoDB, from `/var/www/moontra`:

| Process | Port | Reachable from |
| --- | --- | --- |
| `moontra-api` (`server.js`) | 3000 | the internet, via nginx to the API host |
| `moontra-bot` (`bot.js`) | 3100 | **localhost only**: never proxied |

The bot holds the wallet key and `POST /run` pays real money out, so its port stays off the
internet. Do not collapse the two back into one process.

Everything below runs as **root**. One account, one pm2 daemon, no `sudo -u` juggling: pm2 keeps a
separate daemon per user, and mixing accounts is what leaves `pm2 list` empty while the bot is
actually running. Keep `.env` at mode 600 and the wallet key stays as protected as the server itself.

**Nothing is deployed on-chain.** Montra streams the holders' share itself, so there is no disperser
or helper contract to deploy. Moontra is launched on Montra's site (or with Montra's own tooling),
paired with MONTRA, from the dev wallet.

**Before you start:** point a DNS `A` record for the API host at the server's public IP and let it
propagate (`dig +short api.example.com`). Certbot cannot issue a certificate until it resolves.

## 1. Base prep

```bash
apt update && apt upgrade -y
apt install -y curl git ufw ca-certificates gnupg
timedatectl set-timezone UTC
```

## 2. Firewall

Only SSH and web. Neither app port is exposed.

Allow the ports by NUMBER, not by the `'Nginx Full'` profile: that profile does not exist until nginx
is installed in step 8, so the rule fails silently here and leaves ufw enabled with SSH as the only
way in. Certbot then cannot be reached for its challenge and fails with `Timeout during connect
(likely firewall problem)`, having correctly resolved the domain.

```bash
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
ufw status
```

On a cloud provider with its own firewall (DigitalOcean, AWS, Hetzner), open 80 and 443 there too. It
sits in front of ufw, so traffic is dropped before the server ever sees it and every check on the box
still looks correct.

## 3. Node.js 22 LTS + npm

`package.json` requires Node >= 20 and the code uses the global `fetch`. Ubuntu's own repo ships an
older Node, so use NodeSource. npm comes with it.

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs
npm install -g pm2
node -v && npm -v && pm2 -v
```

## 4. MongoDB: pick ONE

The bot writes its ledger here and the API reads it. Either a hosted URI or a local server; you do
not need both.

### Option A: a hosted URI (Atlas or similar), nothing to install

Skip straight to the next step and put the connection string in `.env` later:

```ini
MONGODB_URI=mongodb+srv://user:pass@cluster.xxxxx.mongodb.net/?retryWrites=true&w=majority
MONGODB_DB=moontra
```

**Allowlist the server's IP in the provider's network settings.** This is the single most common
reason a fresh deployment appears to hang: the driver waits out its server-selection timeout on every
connect, and PM2 restarts the process into the same wait. Get the IP with `curl -s ifconfig.me`.

### Option B: a local mongod

```bash
curl -fsSL https://www.mongodb.org/static/pgp/server-8.0.asc \
  | gpg -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor
echo "deb [signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse" \
  | tee /etc/apt/sources.list.d/mongodb-org-8.0.list
apt update && apt install -y mongodb-org
systemctl enable --now mongod
systemctl status mongod --no-pager
```

Then `MONGODB_URI=mongodb://127.0.0.1:27017`. It listens on localhost only, which is what you want.

## 5. Clone into /var/www

```bash
mkdir -p /var/www/moontra
cd /var/www/moontra
git clone <your repository URL> .
npm ci --omit=dev
```

Let the clone finish. Interrupting it leaves no `package-lock.json`, and the next command fails with
`npm ci can only install with an existing package-lock.json`, which looks like a broken repo and is
not.

## 6. Configure

```bash
cd /var/www/moontra
cp .env.example .env
nano .env
chmod 600 .env
```

Values for this deployment:

```ini
PORT=3000
BOT_PORT=3100

TOKEN_ADDRESS=                 # blank until Moontra launches
WALLET_PRIVATE_KEY=            # the dev wallet: set at go-live, not now. Must be a plain account (EOA)
DRY_RUN=true

# The quote token Moontra is paired with, and what holders are paid in. These are the defaults.
MONTRA_ADDRESS=0x063f7cc5339f92a5fd7baf3d22233044fda1f327
QUOTE_SYMBOL=MONTRA

REWARD_PCT=50        # streamed to holders as MONTRA, through the Moontra token
BURN_PCT=40          # buys Moontra back and sends it to 0x...dEaD
GAS_PCT=0            # no gas leg: fund this wallet's HYPE by hand
# The dev cut is the remainder, 10%. Blank keeps it in this hot wallet; a cold address is safer.
DEV_PAYOUT_ADDRESS=

# A cycle fires once the claimable MONTRA is worth $20 at MONTRA's price from Montra's API: the
# cycle size the site states (its CYCLE_THRESHOLD of 20 USD).
TRIGGER_MODE=accumulation
CLAIM_EVERY_USD=20
# How often the chain is read and the site's fee gauge written.
POLL_SCHEDULE=* * * * *
# When a distribution may happen: the same string, so every minute's reading may fire one.
TRIGGER_SCHEDULE=* * * * *

MONGODB_URI=                   # from step 4
MONGODB_DB=moontra
API_KEY=                       # any long random string; guards the bot's operator API
CORS_ORIGINS=https://your-site.example,https://www.your-site.example
```

Generate the API key rather than inventing one:

```bash
sed -i "s|^API_KEY=.*|API_KEY=$(openssl rand -hex 32)|" .env
```

Contract addresses other than MONTRA and the registry are not configured: the bot reads them from
Montra's registry at start.

**TLS verification is never turned off**, here or anywhere. If a request to Montra fails with a
certificate or connection error, fix the cause (DNS, a proxy, the clock); do not disable the check.

## 7. PM2: one command for both

The repo ships `ecosystem.config.js`, so both processes start together.

```bash
cd /var/www/moontra
pm2 start ecosystem.config.js
pm2 save
pm2 status
```

Two more are worth running **once**, then never again:

```bash
pm2 startup systemd         # prints ONE line: run it, then `pm2 save`
pm2 install pm2-logrotate   # keeps logs from filling the disk
```

Check both are alive. Note `--nostream`, or the command tails forever:

```bash
pm2 status
pm2 logs --nostream --lines 30
curl http://127.0.0.1:3000/health
```

## 8. nginx

```bash
apt install -y nginx
```

This proxies **only** port 3000. The bot's 3100 is deliberately absent.

```bash
tee /etc/nginx/sites-available/api.example.com > /dev/null <<'NGINX'
server {
    listen 80;
    listen [::]:80;
    server_name api.example.com;

    access_log /var/log/nginx/moontra.access.log;
    error_log  /var/log/nginx/moontra.error.log;

    client_max_body_size 1m;

    # The PUBLIC API only. Never add a location for the bot's port (3100):
    # POST /run there pays real money out and is meant to be SSH-only.
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
}
NGINX

ln -s /etc/nginx/sites-available/api.example.com /etc/nginx/sites-enabled/
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx
curl http://api.example.com/health
```

## 9. Certbot / HTTPS

The site is HTTPS, so the API must be: a browser on an HTTPS site refuses to fetch an `http://` API as
mixed content.

```bash
snap install core && snap refresh core
snap install --classic certbot
ln -sf /snap/bin/certbot /usr/bin/certbot

certbot --nginx -d api.example.com --redirect \
  -m you@example.com --agree-tos --no-eff-email

certbot renew --dry-run
systemctl list-timers | grep certbot
```

## 10. Verify

```bash
curl https://api.example.com/health
curl https://api.example.com/token
curl https://api.example.com/stats
curl "https://api.example.com/rewards?limit=5"

# CORS: must echo the site's origin back
curl -s -H "Origin: https://your-site.example" -D- -o /dev/null \
  https://api.example.com/stats | grep -i access-control-allow-origin

# The bot must NOT be reachable from outside
curl -m 5 http://api.example.com:3100/status   # must fail or time out
```

A 403 on the CORS check means the origin is missing from `CORS_ORIGINS`, the usual reason a site shows
placeholder data against a working API.

`/rewards` must return a **`data`** array and a **`meter`** object.

## 11. Dry run

Everything above runs with `DRY_RUN=true`: the claim is an `eth_call` from the wallet, the split,
quotes and transaction bytes are built, and nothing is broadcast.

**A cycle needs a `TOKEN_ADDRESS`.** With it blank the bot idles and a cycle refuses. Rehearse after
Moontra has launched, with the real address and `DRY_RUN=true`.

```bash
cd /var/www/moontra
export API_KEY=$(grep -E '^API_KEY=' .env | cut -d= -f2-)

# WAIT for the port. `pm2 restart` returns as soon as it signals the process, but the bot connects to
# MongoDB BEFORE it listens on 3100, so a curl on the next line can get "connection refused" from a
# bot that is starting normally.
until curl -sf -H "x-api-key: $API_KEY" http://127.0.0.1:3100/status >/dev/null; do sleep 1; done

curl -H "x-api-key: $API_KEY" -X POST http://127.0.0.1:3100/run
```

`POST /run` ignores the trigger schedule and the threshold: it runs a full cycle against whatever is
claimable, however little. That is what makes it useful for a rehearsal, and what makes it a live
payout button once `DRY_RUN=false`.

## 12. Going live (after launch)

First, check the chain WITHOUT putting the key on the box. This reads only: no wallet is
constructed, nothing is signed, so you can confirm the launch pays the address you think it does
before the key for that address is in a file on a server:

```bash
cd /var/www/moontra
node scripts/claimable.js 0xYOUR_TOKEN --wallet 0xYOUR_DEV_WALLET
```

It prints the pool's fee recipient, what is claimable now in MONTRA and USD, and whether your wallet
is the recipient. If it is not, stop here: no amount of configuration downstream fixes it.

Then the full preflight, which can read the key:

```bash
nano .env      # set TOKEN_ADDRESS and WALLET_PRIVATE_KEY
npm run check  # every line ✓, including the recipient
```

Fund the wallet with **HYPE on Elysium**: the bot's income is MONTRA and cannot pay for its own first
transaction. Deposit it from a plain HyperEVM wallet (an EOA). A deposit from an account that has
code is credited to a different address.

Then:

```bash
cd /var/www/moontra
export API_KEY=$(grep -E '^API_KEY=' .env | cut -d= -f2-)

pm2 restart moontra-bot --update-env   # still DRY_RUN=true
# WAIT for the port, as in step 11: the bot connects to MongoDB and takes its lock before it
# listens on 3100, so a curl on the next line can be refused by a bot that is starting normally.
until curl -sf -H "x-api-key: $API_KEY" http://127.0.0.1:3100/status >/dev/null; do sleep 1; done
curl -H "x-api-key: $API_KEY" -X POST http://127.0.0.1:3100/run

# read the cycle, then, only with the owner's go-ahead:
nano .env      # DRY_RUN=false
pm2 restart moontra-bot --update-env
until curl -sf -H "x-api-key: $API_KEY" http://127.0.0.1:3100/status >/dev/null; do sleep 1; done
pm2 logs moontra-bot
```

The first live cycle is the test that Montra's RPC carries each send. Watch it.

Stop paying out at any time without touching the public API (the gauge and the recipient check
keep running while paused):

```bash
curl -H "x-api-key: $API_KEY" -X POST http://127.0.0.1:3100/pause
```

If a leg fails, see "Recovery" in `README.md` (`scripts/recover.js`).

## Redeploying

```bash
cd /var/www/moontra
git pull
npm ci --omit=dev
pm2 restart moontra-api moontra-bot --update-env

# WAIT before checking anything. `pm2 restart` returns as soon as it signals the process, but BOTH
# processes connect to MongoDB before they listen. A curl on the next line gets a 502 from nginx, or
# an empty body, from an API that is starting normally.
until curl -sf https://api.example.com/health >/dev/null; do sleep 1; done
curl -s https://api.example.com/stats | head -c 200
```

## Operational watch-list

- **Wallet HYPE.** Watch `wallet.hypeBalance` against `gasReserveHype` in `GET /status`; below the
  reserve, cycles refuse to start rather than claiming and failing to pay out. With `GAS_PCT=0`
  nothing refills it: top it up by hand. A cycle costs roughly five sends.
- **`feeRecipientOk`.** If this flips to `false`, the pool is paying someone else. Treat the key as
  compromised: whoever holds it can redirect the fee stream for good.
- **`failedLegs`.** A failed leg leaves its share in the wallet as MONTRA until `scripts/recover.js`
  sends it on.
- **A quiet stretch is not a symptom.** A cycle needs the claimable amount to clear the threshold;
  until then the scheduler logs why it is holding and the fees keep accruing. `GET /status` reports
  the gate and both schedules under `trigger`.
- **Parked distributions.** If new money is under 1% of what is still streaming, Montra parks it for
  a later distribution. The ledger row says `parked`; nothing is lost.

## Troubleshooting

**Everything hangs / PM2 keeps restarting.** Almost always the database. The driver waits out its
server-selection timeout, the process exits, PM2 restarts it, and it waits again. Check with:

```bash
pm2 logs --nostream --lines 40
pm2 status                   # a climbing restart count is the tell
```

On a hosted URI, the usual cause is the server's IP not being allowlisted in the provider's network
settings (step 4). On a local mongod, `systemctl status mongod`.

**`refusing to start live: the launch failed its trust checks`.** The bot found a problem it names in
the line above: the pool is not quoted in MONTRA, its hook is not one Montra's registry names, or a
quote is not enabled. Do not go live until `npm run check` shows `launch` as `✓`.

**`pm2 list` is empty but the bot is running.** Two pm2 daemons: something was started under a
different account. Everything here runs as root; check with `whoami` before any pm2 command.

**`another moontra bot holds the lock (host …, pid …) until …; stop it first`.** A live bot is
already running against this database (a second pm2 daemon, or a laptop pointed at the hosted URI):
the starting bot saw it renew its lock. Only one may run: stop the one named.

**The bot logs `waiting to see whether it is still renewed` and its port stays closed.** It found a
lock it does not hold, typically one left by a bot that crashed or was killed before it could
release it. It checks every 10 s and takes the lock 15 s past its expiry if nobody renews it, at
most about 3 minutes on; the wait-for-port loops above simply wait longer. See "One bot at a time"
in `README.md`.

**`npm ci` says it needs an existing package-lock.json.** The clone did not finish. Re-run it and let
it complete.

**`pm2 logs` never returns.** That is not a hang; it tails. Ctrl+C, and use
`pm2 logs --nostream --lines 50` for a one-shot read.

**`npm run check` prints `token ✗` and stops short.** Correct with `TOKEN_ADDRESS` blank: there is
nothing on chain to inspect yet.

**`/stats` shows zeros or nulls through a DRY_RUN cycle.** Also correct. Dry-run rows are marked and
deliberately excluded from the public numbers, so visitors are never shown invented rewards.

**The site shows placeholder data against a working API.** Almost always CORS: `CORS_ORIGINS` must
contain the exact origin including the scheme. Confirm with the `Origin:` curl in step 10.

**Certbot: `Timeout during connect (likely firewall problem)`.** Port 80 is not reachable from the
internet. The domain resolving correctly rules out DNS. Check in this order:

```bash
ufw status verbose                    # 80/tcp and 443/tcp must be ALLOW
ss -tlnp | grep -E ':80|:443'         # nginx must be listening
systemctl status nginx --no-pager
```

If ufw and nginx both look right, the block is the cloud provider's own firewall, which sits in front
of ufw. Open 80 and 443 in its panel.
