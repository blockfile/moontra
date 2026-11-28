'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { buildToken } = require('./token');

test('ticker carries the "$" the site displays; symbol does not', () => {
  const out = buildToken({ name: 'Moontra', symbol: 'MOONTRA', tokenAddress: '0xabc' });
  assert.strictEqual(out.ticker, '$MOONTRA');
  assert.strictEqual(out.symbol, 'MOONTRA');
  assert.strictEqual(out.name, 'Moontra');
  assert.strictEqual(out.contractAddress, '0xabc');
  assert.strictEqual(out.chain, 'Elysium (Montra)');
});

test('pre-launch the contract address is null, not an empty string', () => {
  assert.strictEqual(buildToken({ name: 'Moontra', symbol: 'MOONTRA', tokenAddress: null }).contractAddress, null);
});
