'use strict';
// `npm run check`: the read-only preflight. Builds a chain context with no wallet, takes the
// wallet's address from WALLET_PRIVATE_KEY if one is set, prints the lines and exits 1 unless
// every one is fine. Sends nothing.
process.stdout.on('error', (err) => { if (err.code === 'EPIPE') process.exit(0); throw err; });

const { Wallet } = require('ethers');
const config = require('../src/config');
const { createChainContext } = require('../src/chain/context');
const { fetchQuotePrice, fetchTokenCard } = require('../src/services/montra');
const { runChecks, printLines } = require('./preflight');

function keyAddress() {
  const raw = (process.env.WALLET_PRIVATE_KEY || '').trim();
  if (!raw) return null;
  try { return new Wallet(raw.startsWith('0x') ? raw : `0x${raw}`).address; } catch (err) {
    throw new Error(`Could not parse WALLET_PRIVATE_KEY: ${err.shortMessage || err.message}`);
  }
}

async function main() {
  const ctx = createChainContext({ config });
  const { lines, ok } = await runChecks({ ctx, config, walletAddress: keyAddress(), fetchQuotePrice, fetchTokenCard });
  printLines(lines);
  console.log(ok ? '\nAll checks passed.' : '\nSome checks failed (✗ above).');
  process.exitCode = ok ? 0 : 1;
}

main().catch((err) => { console.error(`[moontra] ${err.message}`); process.exit(1); });
