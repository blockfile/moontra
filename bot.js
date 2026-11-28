'use strict';
const express = require('express');
const config = require('./src/config');
const db = require('./src/db');
const repo = require('./src/db/repository');
const { createChainContext } = require('./src/chain/context');
const { trustProblems } = require('./src/chain/launch');
const { createCycle } = require('./src/jobs/cycle');
const { createRewardScheduler, holdReason } = require('./src/jobs/scheduler');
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
    // A held send blocks every new cycle until it settles; say so at start, not only per tick.
    const held = await holdReason(repo);
    if (held) warn(`no new cycle will start: ${held}`);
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
