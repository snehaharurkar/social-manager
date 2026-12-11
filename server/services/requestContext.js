const { AsyncLocalStorage } = require('node:async_hooks');

const DEFAULT_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const storage = new AsyncLocalStorage();

function runWithContext(ctx, fn) {
  const prev = storage.getStore() || {};
  return storage.run({ ...prev, ...ctx }, fn);
}

function getContext() {
  return storage.getStore() || {};
}

function getCurrentWorkspaceId(explicitWorkspaceId = null) {
  if (explicitWorkspaceId && String(explicitWorkspaceId).trim()) {
    return String(explicitWorkspaceId).trim();
  }
  const store = storage.getStore();
  return store?.workspaceId || DEFAULT_WORKSPACE_ID;
}

module.exports = {
  DEFAULT_WORKSPACE_ID,
  runWithContext,
  getContext,
  getCurrentWorkspaceId
};
