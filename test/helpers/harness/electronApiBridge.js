// Renderer-facing IPC methods exercised by the database harness.

// Fixed credential state for the whole test process; establishValidatedAuth()
// in browserGlobals.js turns it into a validated renderer auth context.
const AUTH_TOKEN = "harness-token";
const AUTH_GENERATION = 0;

function createElectronApi(db, options = {}) {
  if (!db) throw new TypeError("createElectronApi requires a DatabaseManager");
  const cloud = options.cloud;
  // The account each sign-in was scoped to (scopedAccountByGeneration in
  // ipcHandlers.js, written by set-active-account-scope). A test scopes the
  // database before it uses a sign-in, so the first use stands in for that call.
  const scopedAccounts = new Map();
  const scopedAccount = (generation) => {
    if (!scopedAccounts.has(generation)) scopedAccounts.set(generation, db.activeAccountId);
    return scopedAccounts.get(generation);
  };
  // The main process's token generation. A test bumps it to stand in for an
  // account switch while a pass is in flight.
  const authState = {
    generation: AUTH_GENERATION,
    isReplaced: (expected) => expected !== authState.generation,
    // As isStaleSyncAck: the sign-in was replaced, or the account it was scoped
    // to is no longer the active one (a session revoked under the same token).
    isStale: (expected) =>
      authState.isReplaced(expected) || scopedAccount(expected) !== db.activeAccountId,
  };
  return {
    syncGetStatus: async () => options.sync?.status() ?? { state: "idle", library: null },
    syncStartSetup: (region) => options.sync.startSetup(region),
    syncAnswerSetup: (question, answer) => options.sync.answer(question, answer),
    syncCancelSetup: () => options.sync.cancel(),
    syncCreatePairingLink: () => options.sync.createLink(),
    syncPreviewPairingLink: (link) => options.sync.preview(link),
    syncJoinPairingLink: (link, previewId) => options.sync.join(link, previewId),
    syncTurnOff: () => options.sync.turnOff(),
    syncListDevices: () => options.sync.listDevices(),
    syncRemoveDevice: (id) => options.sync.removeDevice(id),
    syncResume: () => options.sync.resume(),
    syncNow: () => options.sync.syncNow(),
    onSyncStatusChanged: (fn) => options.subscribeSync?.("sync-status-changed", fn),
    onSyncPairingAvailable: (fn) => options.subscribeSync?.("sync-pairing-available", fn),
    authState,

    cloudApiRequest: async (opts) => {
      if (!cloud) throw new Error("no fake cloud wired into this electronAPI");
      // Mirrors cloudApiRequest.js's fence: a request pinned to another
      // sign-in is refused before it reaches the cloud.
      if (!opts?.public && authState.isReplaced(opts?.expectedAuthGeneration)) {
        return {
          success: false,
          error: "Authentication context changed",
          code: "AUTH_CONTEXT_CHANGED",
          requestSent: false,
        };
      }
      return cloud.request(opts);
    },

    // Auth
    authGetTokenState: async () => {
      scopedAccount(authState.generation);
      return { token: AUTH_TOKEN, generation: authState.generation };
    },

    // Notes
    getNote: async (id) => db.getNote(id),
    updateNote: async (id, updates) => db.updateNote(id, updates),
    updateNoteShareState: async (id, state) => db.updateNoteShareState(id, state),
    getNoteByClientId: async (clientNoteId) => db.getNoteByClientId(clientNoteId),
    getNoteForCloudRow: async (clientNoteId, cloudId) =>
      db.getNoteForCloudRow(clientNoteId, cloudId),
    keepDeletedNoteTranscript: async (id, transcript, guard) =>
      guard?.accountId !== db.activeAccountId
        ? { success: false, error: "Account changed" }
        : db.keepTranscriptOnDeletedNote(id, transcript),

    // Folders
    getFolders: async (spaceId) => db.getFolders(spaceId),
    // Mirrors isStaleNoteWrite: a guard naming another account or sign-in is refused.
    setFolderParent: async (id, parentFolderId, writeGuard) =>
      writeGuard !== undefined &&
      (writeGuard?.accountId !== db.activeAccountId ||
        writeGuard?.authGeneration !== authState.generation)
        ? { success: false, error: "Account changed" }
        : db.setFolderParent(id, parentFolderId),

    // Spaces
    getSpaces: async () => db.getSpaces(),
    // As get-private-space-id: null for anything but a workspace id or null.
    getPrivateSpaceId: async (workspaceId = null, generation) =>
      generation !== undefined && authState.isStale(generation)
        ? null
        : workspaceId === null || (typeof workspaceId === "string" && workspaceId.trim())
          ? db.getPrivateSpaceId(workspaceId)
          : null,
    setActiveWorkspaceScope: async (scope) =>
      scope.accountId === db.activeAccountId
        ? { success: true, ...db.setActiveWorkspaceScope(scope) }
        : { success: false, code: "ACCOUNT_CHANGED" },
    relocatePrivateSpace: async (from, to, accountId) =>
      accountId === db.activeAccountId
        ? { success: true, ...db.relocatePrivateSpace(from, to) }
        : { success: false, code: "ACCOUNT_CHANGED" },
    purgeSpace: async (id, purgeOptions) => {
      // Mirrors the db-purge-space handler's stale-generation refusal.
      if (
        purgeOptions?.expectedAuthGeneration !== undefined &&
        purgeOptions.expectedAuthGeneration !== AUTH_GENERATION
      ) {
        return {
          success: false,
          error: "Authentication context changed before account cleanup",
          code: "AUTH_CONTEXT_CHANGED",
        };
      }
      return db.purgeSpace(id, purgeOptions);
    },

    // Conversations
    protectConversation: async (...args) => db.protectConversation(...args),
    getNoteWriteGuard: async () => ({
      accountId: db.activeAccountId,
      authGeneration: authState.generation,
    }),
    getDatabaseAccountScope: async () => db.getAccountScope(),
    getAgentConversation: async (id) => db.getAgentConversation(id),

    // Transcriptions
    getTranscriptionById: async (id) => db.getTranscriptionById(id),

    getSharedDictionary: async (workspaceId) => db.getSharedDictionary(workspaceId),

  };
}

module.exports = { createElectronApi, AUTH_TOKEN, AUTH_GENERATION };
