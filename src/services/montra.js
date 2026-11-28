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
