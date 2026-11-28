'use strict';
// node scripts/claimable.js [0xTOKEN] [--wallet 0xADDRESS]
// No key at all: reads who a Montra launch pays its creator fees to and what is claimable now.
// With --wallet, says whether that address is the recipient. TOKEN_ADDRESS is used when no
// token is given.
const { formatUnits, getAddress, isAddress } = require('ethers');
const config = require('../src/config');
const { createChainContext } = require('../src/chain/context');
const { loadLaunch, recipientOf, claimableRaw, same } = require('../src/chain/launch');
const { fetchQuotePrice } = require('../src/services/montra');

function parseArgs(argv) {
  let token = null;
  let wallet = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--wallet') { wallet = argv[++i]; continue; }
    if (token === null) token = argv[i];
    else throw new Error(`unexpected argument ${argv[i]}`);
  }
  for (const [name, v] of [['token', token], ['--wallet', wallet]]) {
    if (v !== null && !isAddress(v)) throw new Error(`${name} is not an address: ${v}`);
  }
  return { token: token && getAddress(token.toLowerCase()), wallet: wallet && getAddress(wallet.toLowerCase()) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const token = args.token || config.tokenAddress;
  if (!token) throw new Error('give a token: node scripts/claimable.js 0xTOKEN (or set TOKEN_ADDRESS)');
  const ctx = createChainContext({ config: { ...config, tokenAddress: token } });
  const launch = await loadLaunch(ctx);
  const [recipient, claimable] = await Promise.all([recipientOf(ctx, launch), claimableRaw(ctx, launch)]);
  let priceUsd = null;
  try { priceUsd = (await fetchQuotePrice()).priceUsd; } catch { /* the price is a nicety here */ }
  const amount = Number(formatUnits(claimable, config.quoteDecimals));
  const usd = typeof priceUsd === 'number' ? `$${(amount * priceUsd).toFixed(2)}` : 'USD unavailable';
  console.log(`token       ${launch.moontra.token}`);
  console.log(`pool        ${launch.moontra.poolId}`);
  console.log(`recipient   ${recipient}`);
  console.log(`claimable   ${amount} ${config.quoteSymbol} (${usd})`);
  if (args.wallet) {
    console.log(same(recipient, args.wallet)
      ? `wallet      ${args.wallet} IS the fee recipient`
      : `wallet      ${args.wallet} is NOT the fee recipient`);
  }
}

main().catch((err) => { console.error(`[moontra] ${err.message}`); process.exit(1); });
