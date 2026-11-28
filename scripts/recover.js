'use strict';
// node scripts/recover.js --cycle <id> --leg reward|burn|gas|dev [--confirm]
//
// A thin client of the running bot's operator API on 127.0.0.1. It never builds a sender, never
// reads the wallet key and never opens the database: the retry runs inside bot.js, the one
// process that holds the key, and never while a cycle is running.
//   without --confirm  prints that cycle's failed legs and the wallet's MONTRA (GET /status)
//   with --confirm     asks the bot to re-run that leg (POST /recover)
const config = require('../src/config');

const LEGS = ['reward', 'burn', 'gas', 'dev'];

function parseArgs(argv) {
  const out = { cycle: null, leg: null, confirm: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--cycle') out.cycle = Number(argv[++i]);
    else if (argv[i] === '--leg') out.leg = argv[++i];
    else if (argv[i] === '--confirm') out.confirm = true;
    else throw new Error(`unexpected argument ${argv[i]}`);
  }
  if (!Number.isInteger(out.cycle) || out.cycle < 1) throw new Error('--cycle <id> is required (a whole number)');
  if (!LEGS.includes(out.leg)) throw new Error(`--leg is required: ${LEGS.join(', ')}`);
  return out;
}

async function call(method, path, body) {
  const headers = { accept: 'application/json' };
  if (config.apiKey) headers['x-api-key'] = config.apiKey;
  if (body) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${config.botPort}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch (err) {
    throw new Error(`the bot is not running on 127.0.0.1:${config.botPort} (${err.cause?.code || err.message}); start it with npm run bot`);
  }
  let json = null;
  try { json = await res.json(); } catch { /* not JSON */ }
  return { status: res.status, json };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const name = args.leg === 'burn' ? 'buyback' : args.leg;
  if (!args.confirm) {
    const { status, json } = await call('GET', '/status');
    if (status !== 200 || !json || typeof json !== 'object') throw new Error(`GET /status on port ${config.botPort} did not answer like the bot (${status}); is something else on BOT_PORT?`);
    const failed = (json.failedLegs || []).filter((f) => f.cycleId === args.cycle);
    console.log(`cycle ${args.cycle}: ${failed.length ? 'failed legs' : 'no failed legs'}`);
    for (const f of failed) console.log(`  ${f.leg}: ${f.error} (${f.at})`);
    console.log(`wallet MONTRA: ${json.wallet && json.wallet.montraBalance}`);
    console.log(failed.some((f) => f.leg === name)
      ? `\nTo retry the ${args.leg} leg: node scripts/recover.js --cycle ${args.cycle} --leg ${args.leg} --confirm`
      : `\ncycle ${args.cycle} has no failed ${args.leg} leg to retry.`);
    return;
  }
  const { status, json } = await call('POST', '/recover', { cycle: args.cycle, leg: args.leg, confirm: true });
  console.log(`${status} ${JSON.stringify(json, null, 2)}`);
  if (status !== 200) process.exitCode = 1;
}

main().catch((err) => { console.error(`[moontra] ${err.message}`); process.exit(1); });
