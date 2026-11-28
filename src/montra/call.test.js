'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { callView, callMany, latestBlock } = require('./call');
const { ERC20 } = require('./abi');
const { fakeRpc } = require('../../test/helpers/fakeRpc');
const { ethCallHandler } = require('../../test/helpers/ethCall');

const TOKEN = '0x00000000000000000000000000000000000000d1';

test('callView encodes, calls at the block tag, decodes', async () => {
  const rpc = fakeRpc({ eth_call: ethCallHandler({ [TOKEN]: { iface: ERC20, fns: { balanceOf: () => [42n] } } }) });
  const r = await callView(rpc, { to: TOKEN, iface: ERC20, fn: 'balanceOf', args: [TOKEN], blockTag: '0x10' });
  assert.equal(r[0], 42n);
  assert.equal(rpc.calls[0].params[1], '0x10');
});

test('callMany batches and keeps order', async () => {
  const rpc = fakeRpc({ eth_call: ethCallHandler({ [TOKEN]: { iface: ERC20, fns: { decimals: () => [18n], symbol: () => ['MONTRA'] } } }) });
  const [d, s] = await callMany(rpc, [
    { to: TOKEN, iface: ERC20, fn: 'decimals' },
    { to: TOKEN, iface: ERC20, fn: 'symbol' },
  ]);
  assert.equal(d[0], 18n);
  assert.equal(s[0], 'MONTRA');
});

test('latestBlock returns numbers and the base fee', async () => {
  const rpc = fakeRpc({ eth_getBlockByNumber: () => ({ number: '0x64', timestamp: '0x5f5e100', baseFeePerGas: '0x1dcd6500' }) });
  assert.deepEqual(await latestBlock(rpc), { number: 100, timestamp: 100000000, baseFeePerGas: 500000000n });
});
