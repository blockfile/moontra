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

// The lines the dry view prints, from GET /status. /status lists only each leg's latest failed
// attempt, newest first and capped, so a leg missing here is not proof it has nothing to retry.
function dryView(json, args) {
  const name = args.leg === 'burn' ? 'buyback' : args.leg;
  const failed = (json.failedLegs || []).filter((f) => f.cycleId === args.cycle);
  const lines = [`cycle ${args.cycle}: ${failed.length ? 'failed legs' : 'no failed legs listed'}`];
  for (const f of failed) lines.push(`  ${f.leg}: ${f.error} (${f.at})`);
  lines.push(`wallet MONTRA: ${json.wallet && json.wallet.montraBalance}`);
  const retry = `node scripts/recover.js --cycle ${args.cycle} --leg ${args.leg} --confirm`;
  if (failed.some((f) => f.leg === name)) {
    lines.push('', `To retry the ${args.leg} leg: ${retry}`);
  } else {
    lines.push('', `no failed ${args.leg} leg is listed for cycle ${args.cycle}. GET /status lists only the latest failures`
      + ' (each leg\'s last attempt, newest first), so an older one may not show here;'
      + ` --confirm lets the bot decide, and it refuses a leg that did not fail: ${retry}`);
  }
  return lines;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.confirm) {
    const { status, json } = await call('GET', '/status');
    if (status !== 200 || !json || typeof json !== 'object') throw new Error(`GET /status on port ${config.botPort} did not answer like the bot (${status}); is something else on BOT_PORT?`);
    for (const l of dryView(json, args)) console.log(l);
    return;
  }
  const { status, json } = await call('POST', '/recover', { cycle: args.cycle, leg: args.leg, confirm: true });
  console.log(`${status} ${JSON.stringify(json, null, 2)}`);
  if (status !== 200) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => { console.error(`[moontra] ${err.message}`); process.exit(1); });
}

module.exports = { parseArgs, dryView };
