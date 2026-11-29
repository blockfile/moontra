'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.TOKEN_ADDRESS = '0x7a11000000000000000000000000000000007a11';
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
  assert.deepEqual(parseCard({}), { priceUsd: null, marketCapUsd: null, holders: null, supply: null, feesEarned: null, launchBlock: null });
  assert.deepEqual(parseCard(null), { priceUsd: null, marketCapUsd: null, holders: null, supply: null, feesEarned: null, launchBlock: null });
  assert.equal(parseCard({ priceUsd: 'x', stats: { creatorFees: '1.5' } }).feesEarned, null);
  for (const bad of ['12938644', -1, 1.5, null]) assert.equal(parseCard({ launchBlock: bad }).launchBlock, null, String(bad));
});

test('the launch block is kept: where the holder index begins', () => {
  assert.equal(parseCard({ launchBlock: 12938644 }).launchBlock, 12938644);
});

test('MONTRA\'s price and HYPE\'s come from /api/config\'s quote list', () => {
  const cfg = { quotes: [{ address: '0x0000000000000000000000000000000000000000', symbol: 'HYPE', native: true, usd: 66 }, { address: '0x063f7cc5339f92a5fd7baf3d22233044fda1f327', usd: 0.0165 }] };
  assert.deepEqual(parseQuotePrice(cfg, '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327'), { priceUsd: 0.0165, hypeUsd: 66 });
  assert.deepEqual(parseQuotePrice({ quotes: [] }, '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327'), { priceUsd: null, hypeUsd: null });
  assert.deepEqual(parseQuotePrice({ quotes: [{ address: '0x0000000000000000000000000000000000000000', usd: 'x' }] }, '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327'), { priceUsd: null, hypeUsd: null });
});

test('the token card is fetched by its lowercased address', async () => {
  const seen = [];
  await fetchTokenCard({ fetchFn: async (url) => { seen.push(url); return CARD; } });
  assert.equal(seen[0], 'https://api.montramarkets.xyz/api/tokens/0x7a11000000000000000000000000000000007a11');
  await fetchQuotePrice({ fetchFn: async (url) => { seen.push(url); return { quotes: [] }; } });
  assert.equal(seen[1], 'https://api.montramarkets.xyz/api/config');
});
