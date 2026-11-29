'use strict';

const { MongoClient } = require('mongodb');
const config = require('../config');

let client = null;
let db = null;

/** Connect once and create indexes. Safe to call repeatedly (idempotent). */
async function connect() {
  if (db) return db;
  const c = new MongoClient(config.mongoUri);
  await c.connect();
  client = c;
  db = c.db(config.mongoDb);

  await Promise.all([
    db.collection('cycles').createIndex({ id: 1 }, { unique: true }),
    db.collection('steps').createIndex({ id: 1 }, { unique: true }),
    db.collection('steps').createIndex({ cycle_id: 1 }),
    // The public feed pages by descending id, and the distributed total
    // filters by (reward_token, status) - both are served on every poll.
    db.collection('distributions').createIndex({ id: -1 }),
    db.collection('distributions').createIndex({ reward_token: 1, status: 1 }),
    // One row per send leg and step: the ledger of every transaction.
    db.collection('sends').createIndex({ cycle_id: 1, leg: 1, step: 1 }, { unique: true }),
    db.collection('sends').createIndex({ status: 1 }),
    // Holders' payouts from the token's logs: one per log, paged newest first per token.
    db.collection('payouts').createIndex({ tx_hash: 1, log_index: 1 }, { unique: true }),
    db.collection('payouts').createIndex({ token: 1, block: -1, log_index: -1 }),
    // Every address that has received the token: the pusher's candidates.
    db.collection('holders').createIndex({ token: 1, address: 1 }, { unique: true }),
    // The pusher's pacing and daily budget read its own sends by time.
    db.collection('sends').createIndex({ cycle_id: 1, at: -1 }),
  ]);

  return db;
}

function getDb() {
  if (!db) throw new Error('MongoDB not connected — call connect() first');
  return db;
}

async function close() {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}

module.exports = { connect, getDb, close };
