'use strict';
const { MongoMemoryServer } = require('mongodb-memory-server');
// Starts an in-memory mongod and points config at it. Call before requiring anything that
// requires src/config; returns stop().
async function startMongo(dbName) {
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  process.env.MONGODB_DB = dbName;
  return { stop: () => mongod.stop() };
}
module.exports = { startMongo };
