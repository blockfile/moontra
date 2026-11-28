'use strict';
const { toQuantity } = require('ethers');
const { decodeRevert } = require('./errors');
const { RpcError } = require('../rpc/client');

function txFor({ to, iface, fn, args = [], from, value }) {
  const tx = { to, data: iface.encodeFunctionData(fn, args) };
  if (from) tx.from = from;
  if (value !== undefined && value !== null) tx.value = toQuantity(value);
  return tx;
}

function withRevert(err) {
  const revert = err instanceof RpcError ? decodeRevert(err.data) : null;
  if (revert) { err.revert = revert; err.message = `${err.message}: ${revert.name}`; }
  return err;
}

async function callView(rpc, opts) {
  const { iface, fn, blockTag = 'latest' } = opts;
  try {
    const out = await rpc.call('eth_call', [txFor(opts), blockTag]);
    return iface.decodeFunctionResult(fn, out);
  } catch (err) {
    throw withRevert(err);
  }
}

async function callMany(rpc, calls, { blockTag = 'latest' } = {}) {
  const results = [];
  for (let i = 0; i < calls.length; i += 50) {
    const chunk = calls.slice(i, i + 50);
    const out = await rpc.batch(chunk.map((c) => ({ method: 'eth_call', params: [txFor(c), c.blockTag || blockTag] })));
    out.forEach((o, j) => {
      if (o.error) throw withRevert(o.error);
      results.push(chunk[j].iface.decodeFunctionResult(chunk[j].fn, o.result));
    });
  }
  return results;
}

async function latestBlock(rpc) {
  const b = await rpc.call('eth_getBlockByNumber', ['latest', false]);
  return { number: Number(BigInt(b.number)), timestamp: Number(BigInt(b.timestamp)), baseFeePerGas: BigInt(b.baseFeePerGas ?? 0) };
}

module.exports = { callView, callMany, latestBlock, txFor };
