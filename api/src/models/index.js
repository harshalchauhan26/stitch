import mongoose from 'mongoose';

export * from './org.js';
export * from './config.js';
export * from './crm.js';
export * from './orders.js';
export * from './integrations.js';
export * from './enquiries.js';

/** Creates every collection up front: collections must exist before they are written inside a transaction. Quick. */
export async function ensureCollections() {
  for (const model of Object.values(mongoose.models)) await model.createCollection();
}

/** Builds each model's indexes (and drops ones no longer declared). Can be slow on a big collection, so the server runs it
 *  after it is answering; a slow model is logged so a stuck build shows in the logs. */
export async function ensureIndexes(log = () => {}) {
  for (const model of Object.values(mongoose.models)) {
    const t = Date.now();
    const slow = setTimeout(() => log(`indexes: still building ${model.modelName}`), 10000);  // a build that never ends still names its model
    try { await model.syncIndexes(); } finally { clearTimeout(slow); }
    if (Date.now() - t > 2000) log(`indexes: ${model.modelName} took ${Math.round((Date.now() - t) / 1000)}s`);
  }
}

export async function ensureSchema() {
  await ensureCollections();
  await ensureIndexes();
}
