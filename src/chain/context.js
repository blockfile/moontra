'use strict';
const { createRpc } = require('../rpc/client');
const { guardSends } = require('../send/dryrun');
const { createScheduler } = require('../send/scheduler');
const { createReceipts } = require('../send/receipts');
const { createNonces } = require('../send/nonces');
const { createSender } = require('../send/sender');
const { loadAddresses } = require('../montra/registry');

// Everything a chain module needs, built once per process. The public API never builds one:
// it reads the ledger only. `repo` persists each send's bytes so a restart can settle them.
function createChainContext({ config, wallet = null, repo = null, fetchImpl = globalThis.fetch, sleep, now = Date.now, read, sendRpc }) {
  const readRpc = read || createRpc({ url: config.rpcUrl, fetchImpl, sleep, allowSend: false });
  const sendBase = sendRpc || createRpc({ url: config.sendRpcUrl, fetchImpl, sleep });
  const guarded = guardSends(sendBase, { dryRun: config.dryRun });
  const scheduler = createScheduler({ perMin: config.sendPerMin, gapMs: config.sendGapMs, approvalsPerMin: config.approvalsPerMin, transfersPerMin: config.transfersPerMin, now, sleep });
  const receipts = createReceipts({ rpc: readRpc, intervalMs: config.receiptPollMs, timeoutMs: config.receiptTimeoutMs, sleep, now });
  const nonces = createNonces({ rpc: guarded });
  const sender = createSender({ rpc: guarded, feeRpc: readRpc, scheduler, receipts, nonces, chainId: config.chainId, dryRun: config.dryRun, sleep });
  let cached = null;
  return {
    config,
    read: readRpc,
    sendRpc: guarded,
    sender,
    wallet,
    repo,
    dryRun: Boolean(config.dryRun),
    now,
    async addresses() {
      if (!cached) cached = await loadAddresses(readRpc, config.registry);
      return cached;
    },
  };
}

module.exports = { createChainContext };
