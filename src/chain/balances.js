'use strict';
const { ERC20 } = require('../montra/abi');
const { callView } = require('../montra/call');

async function hypeBalance(ctx, address = ctx.wallet.address) {
  return BigInt(await ctx.read.call('eth_getBalance', [address, 'latest']));
}
async function tokenBalance(ctx, token, owner = ctx.wallet.address) {
  const [b] = await callView(ctx.read, { to: token, iface: ERC20, fn: 'balanceOf', args: [owner] });
  return BigInt(b);
}
async function allowance(ctx, token, spender, owner = ctx.wallet.address) {
  const [a] = await callView(ctx.read, { to: token, iface: ERC20, fn: 'allowance', args: [owner, spender] });
  return BigInt(a);
}

module.exports = { hypeBalance, tokenBalance, allowance };
