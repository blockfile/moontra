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
