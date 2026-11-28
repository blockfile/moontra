'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { dryView, parseArgs } = require('./recover');

const status = {
  wallet: { montraBalance: 712.5 },
  lastCycle: { id: 15, status: 'complete', note: 'failed legs: buyback', error: null, finished_at: 'T2' },
  failedLegs: [
    { cycleId: 12, leg: 'buyback', error: 'TooLittleReceived', at: 'T1' },
    { cycleId: 9, leg: 'gas', error: 'no route', at: 'T0' },
  ],
};

test('minor 1: the dry view lists the asked cycle\'s failed legs and how to retry one', () => {
  const out = dryView(status, parseArgs(['--cycle', '12', '--leg', 'burn'])).join('\n');
  assert.match(out, /cycle 12: failed legs/);
  assert.match(out, /buyback: TooLittleReceived \(T1\)/);
  assert.match(out, /wallet MONTRA: 712.5/);
  assert.match(out, /node scripts\/recover\.js --cycle 12 --leg burn --confirm/);
});

test('minor 1: when the asked leg is not listed, the dry view says only the latest failures are listed and --confirm lets the bot decide', () => {
  const out = dryView(status, parseArgs(['--cycle', '3', '--leg', 'reward'])).join('\n');
  assert.match(out, /cycle 3: no failed legs listed/);
  assert.match(out, /only the latest failures/);
  assert.match(out, /--confirm/);
  assert.match(out, /node scripts\/recover\.js --cycle 3 --leg reward --confirm/);
  const other = dryView(status, parseArgs(['--cycle', '12', '--leg', 'gas'])).join('\n');
  assert.match(other, /no failed gas leg is listed for cycle 12/);
});

test('the arguments are checked before anything is asked of the bot', () => {
  assert.throws(() => parseArgs(['--leg', 'burn']), /--cycle/);
  assert.throws(() => parseArgs(['--cycle', '3', '--leg', 'swap']), /--leg/);
  assert.throws(() => parseArgs(['--cycle', '3', '--leg', 'burn', '--force']), /unexpected argument/);
});
