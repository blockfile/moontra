'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseQuery, toItem, present, DEFAULT_LIMIT, MAX_LIMIT } = require('./payouts');

test('the site\'s own query (page=1&limit=8) is taken as it is', () => {
  assert.deepEqual(parseQuery({ page: '1', limit: '8' }), { page: 1, limit: 8, wallet: '', unmatchable: false });
  assert.equal(DEFAULT_LIMIT, 8);
});

test('page and limit fall back or clamp; junk never throws', () => {
  assert.equal(parseQuery({}).page, 1);
  assert.equal(parseQuery({ page: '0' }).page, 1);
  assert.equal(parseQuery({ page: '-3' }).page, 1);
  assert.equal(parseQuery({ page: '2.5' }).page, 1);
  assert.equal(parseQuery({ page: ['2', '3'] }).page, 1);
  assert.equal(parseQuery({ page: '7' }).page, 7);
  assert.equal(parseQuery({ limit: '0' }).limit, 1);
  assert.equal(parseQuery({ limit: '999' }).limit, MAX_LIMIT);
  assert.equal(parseQuery({ limit: 'abc' }).limit, DEFAULT_LIMIT);
});

test('the wallet search is trimmed and lowercased; what cannot be part of an address matches nothing', () => {
  assert.equal(parseQuery({ wallet: '  0xAbC ' }).wallet, '0xabc');
  for (const w of ['vitalik.eth', '0x12$', '.*', 'a'.repeat(43), ['0xab']]) {
    const q = parseQuery({ wallet: w });
    assert.equal(q.wallet, '', String(w));
    assert.equal(q.unmatchable, typeof w === 'string', String(w));
  }
  assert.equal(parseQuery({ wallet: '' }).unmatchable, false);
});

const row = {
  token: '0x7a11', kind: 'push', wallet: '0x1111111111111111111111111111111111111111', by: '0x22', amount_raw: '170000000000',
  amount: '0.00000017', bounty_raw: '1', tx_hash: `0x${'ab'.repeat(32)}`, log_index: 3, block: 1234, at: '2026-11-29T01:02:03.000Z',
};

test('a stored payout becomes the item the site reads: wallet, amount as a string, ISO timestamp, txHash', () => {
  assert.deepEqual(toItem(row, 'https://explorer.example/tx/'), {
    id: `0x${'ab'.repeat(32)}:3`,
    wallet: row.wallet,
    amount: '0.00000017',
    timestamp: '2026-11-29T01:02:03.000Z',
    txHash: row.tx_hash,
    type: 'push',
    block: 1234,
    txUrl: `https://explorer.example/tx/0x${'ab'.repeat(32)}`,
  });
  assert.equal(toItem(row, null).txUrl, null);
});

test('payouts of one keeper batch share a transaction but never an id', () => {
  const a = toItem({ ...row, log_index: 0 }, null);
  const b = toItem({ ...row, log_index: 1, wallet: `0x${'3'.repeat(40)}` }, null);
  assert.equal(a.txHash, b.txHash);
  assert.notEqual(a.id, b.id);
});

test('the body carries items and total, the two keys the site\'s normaliser reads', () => {
  const body = present({ rows: [row], total: 237 }, { page: 2, limit: 8 }, null);
  assert.deepEqual(Object.keys(body), ['items', 'total', 'page', 'limit']);
  assert.equal(body.total, 237);
  assert.equal(body.items.length, 1);
  assert.equal('data' in body, false); // the site would read `data` in place of the body
});
