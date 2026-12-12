const { linkNote } = require("./harness/legacyRows");
// The account-scoped sync handlers as main registers them, over a real
// database: the sign-in fence on push acks and pulled rows, chat acks recorded
// for the account that sent them, the scoped audio deletes, the seed IPCs, and
// the dictionary and snippets every window receives when the account changes.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// First: its electron stub is what DatabaseManager loads against.
const { createDb } = require("./harness/db.js");
const { call } = require("./harness/cliBridge.js");
const { withDevicePolicy } = require("./harness/devicePolicy");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const broadcasts = [];
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "account-scoped-sync-ipc-"));
let tokenState = { token: "token-a", generation: 3 };

const electronStub = {
  app: {
    getPath: () => userDataDirectory,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: { showItemInFolder: (filePath) => revealedAudio.push(filePath) },
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath) {
    if (request === "./tokenStore") {
      return {
        get: () => tokenState.token,
        getState: () => ({ ...tokenState }),
        subscribe: () => () => {},
      };
    }
    if (request === "./windowBroadcast") {
      return { broadcastToWindows: (channel, data) => broadcasts.push([channel, data]) };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

const deletedAudio = [];
const readAudio = [];
const revealedAudio = [];
const audioStorageStub = {
  getAudioPath: (id) => {
    readAudio.push(id);
    return `audio-${id}.webm`;
  },
  getAudioBuffer: (id) => {
    readAudio.push(id);
    return Buffer.from("recording");
  },
  deleteAudio: (id) => {
    deletedAudio.push(id);
    return { success: true };
  },
};
const target = {
  sessionId: "test-session",
  // Signed out until a test's database replaces it; setup reads the account scope.
  databaseManager: { activeAccountId: null },
  audioStorageManager: audioStorageStub,
};

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target._broadcastAccountScopedSettings = Ctor.prototype._broadcastAccountScopedSettings;
  target._broadcastDatabaseAccountScope = Ctor.prototype._broadcastDatabaseAccountScope;
  target._claimSignedOutPrivateNotes = Ctor.prototype._claimSignedOutPrivateNotes;
  target.createFolderWithEffects = Ctor.prototype.createFolderWithEffects;
  target._noteFilesEnabled = false;
  const fakeThis = new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
  Ctor.prototype.setupHandlers.call(withDevicePolicy(fakeThis));
});

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(userDataDirectory, { recursive: true, force: true });
});

function setup(t) {
  const db = createDb(t);
  if (!db) return null;
  target.databaseManager = db;
  target.audioStorageManager = audioStorageStub;
  tokenState = { token: "token-a", generation: 3 };
  broadcasts.length = 0;
  deletedAudio.length = 0;
  readAudio.length = 0;
  revealedAudio.length = 0;
  return db;
}

const invoke = (channel, ...args) => handlers.get(channel)({}, ...args);

test("a fork or a saved-message edit reaches only the active account's chats", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  const chat = db.createAgentConversation("A's chat");
  const message = db.addAgentMessage(chat.id, "user", "A's question");
  db.setActiveAccountId("account-b");

  assert.equal(await invoke("db-fork-agent-conversation", chat.id, message.id, null), null);
  assert.equal(await invoke("db-update-agent-message", message.id, "B's text", null), null);
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM agent_conversations").get().n,
    1,
    "no copy of A's chat was made"
  );
  assert.equal(
    db.db.prepare("SELECT content FROM agent_messages WHERE id = ?").get(message.id).content,
    "A's question"
  );
});

test("a recording is deleted only for a dictation the active account can see", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  const { id } = db.saveTranscription("A dictated this", null, { clientTranscriptionId: "a-t" });
  db.setActiveAccountId("account-b");

  assert.equal((await invoke("delete-transcription-audio", id)).success, false);
  const CliBridge = require("../../src/helpers/cliBridge.js");
  assert.throws(
    () => call(new CliBridge(target), "DELETE", `/v1/transcriptions/${id}/audio`),
    /not found/
  );
  assert.deepEqual(deletedAudio, [], "B can't delete A's recording");

  db.setActiveAccountId("account-a");
  assert.equal((await invoke("delete-transcription-audio", id)).success, true);
  assert.deepEqual(deletedAudio, [id]);
});

test("another account cannot read, reveal, or retry a cached history recording", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  const { id } = db.saveTranscription("A dictated this");
  db.setActiveAccountId("account-b");

  assert.equal(await invoke("get-audio-path", id), null);
  assert.equal(await invoke("get-audio-buffer", id), null);
  assert.equal((await invoke("show-audio-in-folder", id)).success, false);
  assert.equal((await invoke("retry-transcription", id, {})).success, false);
  assert.deepEqual(readAudio, [], "the other account never reaches the recording");
  assert.deepEqual(revealedAudio, []);

  db.setActiveAccountId("account-a");
  assert.equal(await invoke("get-audio-path", id), `audio-${id}.webm`);
  assert.ok((await invoke("get-audio-buffer", id)) instanceof ArrayBuffer);
  assert.equal((await invoke("show-audio-in-folder", id)).success, true);
  assert.deepEqual(revealedAudio, [`audio-${id}.webm`]);
});

test("another account can't edit a dictation's text", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  const { id } = db.saveTranscription("A dictated this");
  db.setActiveAccountId("account-b");
  assert.equal((await invoke("update-transcription-text", id, "B wrote this")).success, false);
  db.setActiveAccountId("account-a");
  assert.equal(db.getTranscriptionById(id).text, "A dictated this");
  assert.equal((await invoke("update-transcription-text", id, "A edited this")).success, true);
  assert.equal(db.getTranscriptionById(id).text, "A edited this");
});

test("deleting all audio and its storage count leave another account's recordings out", async (t) => {
  const db = setup(t);
  if (!db) return;
  const AudioStorageManager = require("../../src/helpers/audioStorage");
  const audio = new AudioStorageManager();
  target.audioStorageManager = audio;
  const record = (accountId, text) => {
    db.setActiveAccountId(accountId);
    const { id } = db.saveTranscription(text);
    const { path: filePath } = audio.saveAudio(id, Buffer.from(text));
    db.updateTranscriptionAudio(id, { hasAudio: 1 });
    return { id, filePath };
  };
  const a = record("account-a", "A's recording");
  const b = record("account-b", "B's recording");
  const orphan = audio.saveAudio(9999, Buffer.from("no row")).path;

  assert.equal((await invoke("get-audio-storage-usage")).fileCount, 2, "B's and the orphan");
  await invoke("delete-all-audio");
  assert.equal(fs.existsSync(a.filePath), true, "A's recording stays");
  assert.equal(fs.existsSync(b.filePath), false);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(db.getTranscriptionById(b.id).has_audio, 0);
  db.setActiveAccountId("account-a");
  assert.equal(db.getTranscriptionById(a.id).has_audio, 1);
  assert.equal((await invoke("get-audio-storage-usage")).fileCount, 1);
});

test("the seed IPCs write a cached list only into a database that has never held one", async (t) => {
  const db = setup(t);
  if (!db) return;
  await assert.rejects(invoke("db-seed-dictionary", "Kubernetes"), /array/);
  await assert.rejects(invoke("db-seed-snippets", {}), /array/);

  assert.equal((await invoke("db-seed-dictionary", ["Kubernetes"])).seeded, true);
  assert.equal(
    (await invoke("db-seed-snippets", [{ trigger: "addr", replacement: "A's address" }])).seeded,
    true
  );
  assert.equal((await invoke("db-seed-dictionary", ["Terraform"])).seeded, false);
  assert.equal(
    (await invoke("db-seed-snippets", [{ trigger: "sig", replacement: "A" }])).seeded,
    false
  );
  assert.deepEqual(db.getDictionary(), ["Kubernetes"]);
});

test("audio retention expires a recording whoever owns it, signed out too", async (t) => {
  const db = setup(t);
  if (!db) return;
  const AudioStorageManager = require("../../src/helpers/audioStorage");
  const audio = new AudioStorageManager();
  const record = (accountId, text, ageDays) => {
    db.setActiveAccountId(accountId);
    const { id } = db.saveTranscription(text);
    const { path: filePath } = audio.saveAudio(id, Buffer.from(text));
    const modified = new Date(Date.now() - ageDays * 86400000);
    fs.utimesSync(filePath, modified, modified);
    db.updateTranscriptionAudio(id, { hasAudio: 1 });
    return { id, filePath };
  };
  const expiredA = record("account-a", "A's old recording", 90);
  const expiredB = record("account-b", "B's old recording", 90);
  const freshB = record("account-b", "B's new recording", 1);

  db.setActiveAccountId(null);
  assert.equal(audio.cleanupExpiredAudio(30, db).deleted, 2);

  assert.equal(fs.existsSync(expiredA.filePath), false, "signed out, A's expired file goes");
  assert.equal(fs.existsSync(expiredB.filePath), false, "signed out, B's expired file goes");
  assert.equal(fs.existsSync(freshB.filePath), true, "a recording inside the period stays");
  db.setActiveAccountId("account-a");
  assert.equal(db.getTranscriptionById(expiredA.id).has_audio, 0);
  db.setActiveAccountId("account-b");
  assert.equal(db.getTranscriptionById(expiredB.id).has_audio, 0);
  assert.equal(db.getTranscriptionById(freshB.id).has_audio, 1);
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a dictation in flight across a switch belongs to whoever spoke it", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  await tick();
  const spokenAt = new Date().toISOString();
  await tick();
  db.setActiveAccountId("account-b");

  const saved = await invoke("db-save-transcription", "A's late dictation", null, {
    clientTranscriptionId: "late",
    analyticsOccurredAt: spokenAt,
  });
  db.recordAnalyticsEvent({
    eventId: "late",
    wordCount: 3,
    occurredAt: spokenAt,
    localDate: spokenAt.slice(0, 10),
  });
  await new Promise(setImmediate);

  const owner = (table, where) =>
    db.db.prepare(`SELECT account_id FROM ${table} WHERE ${where}`).get().account_id;
  assert.equal(owner("transcriptions", `id = ${saved.id}`), "account-a");
  assert.equal(owner("analytics_events", "event_id = 'late'"), "account-a");
  assert.equal(db.getTranscriptionById(saved.id), null, "B can't see or push it");
  assert.deepEqual(
    broadcasts.filter(([channel]) => channel === "transcription-added"),
    [],
    "B's open history isn't told about it"
  );
  db.setActiveAccountId("account-a");
  assert.equal(db.getTranscriptionById(saved.id).text, "A's late dictation");
});

test("a dictation spoken signed out stays unattributed if an account arrives first", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId(null);
  await tick();
  const spokenAt = new Date().toISOString();
  await tick();
  db.setActiveAccountId("account-a");

  const saved = await invoke("db-save-transcription", "guest dictation", null, {
    analyticsOccurredAt: spokenAt,
  });

  assert.equal(saved.transcription.account_id, null);
  assert.equal(db.getTranscriptionById(saved.id).text, "guest dictation", "A can still see it");
  await new Promise(setImmediate);
});

test("a dictation with no spoken time, or spoken after the switch, is the active account's", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  await tick();
  db.setActiveAccountId("account-b");
  await tick();

  const noTime = await invoke("db-save-transcription", "no time");
  const after = await invoke("db-save-transcription", "after the switch", null, {
    analyticsOccurredAt: new Date().toISOString(),
  });

  assert.equal(noTime.transcription.account_id, "account-b");
  assert.equal(after.transcription.account_id, "account-b");
  await new Promise(setImmediate);
});

test("main reports whether the account changed since a recording started", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  await tick();
  const startedBeforeSwitch = new Date().toISOString();
  await tick();

  db.setActiveAccountId("account-a");
  assert.equal(
    await invoke("db-account-changed-since", startedBeforeSwitch),
    false,
    "re-scoping the same account after a token rotation isn't a change"
  );
  db.setActiveAccountId("account-b");
  assert.equal(await invoke("db-account-changed-since", startedBeforeSwitch), true);
  await tick();
  assert.equal(await invoke("db-account-changed-since", new Date().toISOString()), false);
  assert.equal(await invoke("db-account-changed-since", undefined), false);
  db.setActiveAccountId(null);
  assert.equal(
    await invoke("db-account-changed-since", startedBeforeSwitch),
    true,
    "signing out left the account the recording was spoken under"
  );
});

test("a guest who signs in mid-recording, or a scope restored late, changed no account", async (t) => {
  const db = setup(t);
  if (!db) return;
  await tick();
  const startedSignedOut = new Date().toISOString();
  await tick();
  db.setActiveAccountId("account-a");

  assert.equal(await invoke("db-account-changed-since", startedSignedOut), false);
});

test("a queued dictionary delta from another account is refused", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  db.applyDictionaryChanges({ add: ["SharedProduct", "A's word"] });
  db.setActiveAccountId("account-b");
  db.applyDictionaryChanges({ add: ["SharedProduct", "B's word"] });

  const result = await invoke(
    "db-apply-dictionary-changes",
    { remove: ["SharedProduct"], add: ["A's renamed word"] },
    "account-a"
  );

  assert.equal(result.stale, true);
  assert.deepEqual(db.getDictionary().sort(), ["B's word", "SharedProduct"]);
  db.setActiveAccountId("account-a");
  assert.deepEqual(db.getDictionary().sort(), ["A's word", "SharedProduct"]);
});

test("the private-space IPCs check their arguments and the account they were sent for", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");

  for (const scope of [null, "w1", ["w1"], { activeWorkspaceId: 3 }, { defaultWorkspaceId: "" }]) {
    assert.equal((await invoke("set-active-workspace-scope", scope)).success, false);
  }
  assert.equal(
    (
      await invoke("set-active-workspace-scope", {
        activeWorkspaceId: "w2",
        defaultWorkspaceId: "w1",
        accountId: "account-b",
      })
    ).code,
    "ACCOUNT_CHANGED"
  );
  assert.equal(db.activeWorkspaceId, null, "a refused scope changes nothing");
  assert.deepEqual(
    await invoke("set-active-workspace-scope", {
      activeWorkspaceId: "w2",
      defaultWorkspaceId: "w1",
      accountId: "account-a",
    }),
    { success: true }
  );

  const w2 = await invoke("get-private-space-id");
  assert.deepEqual(
    { ...db.db.prepare("SELECT account_id, workspace_id FROM spaces WHERE id = ?").get(w2) },
    { account_id: "account-a", workspace_id: "w2" }
  );
  assert.equal(await invoke("get-private-space-id", "w2"), w2);
  assert.equal(await invoke("get-private-space-id", 7), null);
  assert.equal(await invoke("get-private-space-id", ""), null);

  const pending = db.getDefaultPrivateSpaceId();
  for (const id of [undefined, null, "", 42]) {
    assert.equal((await invoke("bind-default-private-space", id)).success, false);
  }
  assert.equal(
    (await invoke("bind-default-private-space", "w1", "account-b")).code,
    "ACCOUNT_CHANGED"
  );
  assert.equal(
    db.db.prepare("SELECT workspace_id FROM spaces WHERE id = ?").get(pending).workspace_id,
    null
  );
  assert.deepEqual(await invoke("bind-default-private-space", "w1", "account-a"), {
    success: true,
  });
  assert.equal(
    db.db.prepare("SELECT workspace_id FROM spaces WHERE id = ?").get(pending).workspace_id,
    "w1"
  );

  db.setActiveAccountId(null);
  assert.equal((await invoke("bind-default-private-space", "w1")).code, "SIGNED_OUT");
  assert.equal(await invoke("get-private-space-id", "w2"), db._standInPrivateSpaceId());
});

test("copy-note-to-space copies a note into the account's Private and announces it", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  await invoke("set-active-workspace-scope", {
    activeWorkspaceId: "w1",
    defaultWorkspaceId: "w1",
    accountId: "account-a",
  });
  const home = db.getDefaultPrivateSpaceId();
  const team = db.db
    .prepare("INSERT INTO spaces (client_space_id, kind, name) VALUES ('ipc-team', 'team', 'Team')")
    .run().lastInsertRowid;
  db.db
    .prepare("INSERT INTO space_accounts (space_id, account_id) VALUES (?, 'account-a')")
    .run(team);
  const source = db.saveNote("Team note", "body", "personal", null, null, null, team).note;
  linkNote(db, source.id, "cloud-team-note");

  for (const args of [
    [],
    ["7", home],
    [source.id, "home"],
    [source.id, home, "folder"],
    [-1, home],
    [source.id, 1.5],
  ]) {
    assert.equal(await invoke("copy-note-to-space", ...args), null);
  }
  assert.equal(await invoke("copy-note-to-space", source.id, team), null);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS count FROM notes").get().count, 1);

  broadcasts.length = 0;
  const copy = await invoke("copy-note-to-space", source.id, home, null);
  await new Promise(setImmediate);

  assert.equal(copy.space_id, home);
  assert.equal(copy.account_id, "account-a");
  assert.equal(copy.cloud_id, null);
  assert.equal(db.getNote(source.id).cloud_id, "cloud-team-note");
  assert.deepEqual(
    broadcasts.filter(([channel]) => channel === "note-added"),
    [["note-added", copy]]
  );
});

test("relocate-private-space checks its arguments and the account it was sent for", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  await invoke("set-active-workspace-scope", {
    activeWorkspaceId: "w2",
    defaultWorkspaceId: "w1",
    accountId: "account-a",
  });
  await invoke("bind-default-private-space", "w1", "account-a");
  const home = db.getDefaultPrivateSpaceId();
  const note = db.saveNote("In w2", "").note;
  db.ensureDefaultFolders(home);
  const homeFolderIds = db.getFolders(home).map((folder) => folder.id);
  const w2 = note.space_id;
  assert.notEqual(w2, home);

  for (const args of [[], [null], [""], [42], ["w2", ""], ["w2", 7]]) {
    assert.equal((await invoke("relocate-private-space", ...args)).success, false);
  }
  assert.equal(
    (await invoke("relocate-private-space", "w2", null, "account-b")).code,
    "ACCOUNT_CHANGED"
  );
  assert.equal(db.getNote(note.id).space_id, w2, "a refused call moves nothing");

  assert.deepEqual(await invoke("relocate-private-space", "w2", null, "account-a"), {
    success: true,
    notes: 1,
    folders: 0,
  });
  assert.equal(db.getNote(note.id).space_id, home);
  assert.deepEqual(
    db.getFolders(home).map((folder) => folder.id),
    homeFolderIds,
    "the moved defaults fold into the account's already seeded defaults"
  );
  assert.ok(
    broadcasts.some(([channel, space]) => channel === "space-synced" && space.id === home),
    "relocation announces final private scope"
  );
  assert.deepEqual(await invoke("relocate-private-space", "w2", null), {
    success: true,
    notes: 0,
    folders: 0,
  });

  db.setActiveAccountId(null);
  assert.equal((await invoke("relocate-private-space", "w1", null)).code, "SIGNED_OUT");
});

test("conversation privacy IPC refuses stale accounts, foreign rows and malformed references", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("owner");
  const chat = db.createAgentConversation("Root");
  const note = db.saveNote("Private", "canary", "personal").note;
  for (const references of [null, {}, [null], [{ id: note.id }]]) {
    assert.deepEqual(await invoke("db-protect-conversation", chat.id, references, false, "owner"), {
      success: false,
    });
  }
  db.setActiveAccountId("other");
  assert.deepEqual(await invoke("db-protect-conversation", chat.id, [note], false, "owner"), {
    success: false,
  });
  assert.deepEqual(await invoke("db-protect-conversation", chat.id, [note], false, "other"), {
    success: false,
  });
  db.setActiveAccountId("owner");
  assert.deepEqual(await invoke("db-protect-conversation", chat.id, [note], false, "owner"), {
    success: true,
  });
  assert.equal(db.getAgentConversation(chat.id).device_only, 1);
});

for (const operation of ["create", "update"]) {
  for (const existingFolder of [false, true]) {
    test(`${operation}_note cannot write after cancellation/account switch while resolving ${existingFolder ? "existing" : "new"} folder`, async (t) => {
      const db = setup(t);
      if (!db) return;
      const { joinTeamSpace } = require("./harness/teamSpace");
      const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
      const team = joinTeamSpace(db, null, { accountId: "account-a" });
      const note = db.saveNote("Original", "original", "personal", null, null, null, team.id).note;
      if (existingFolder) db.createFolder("Target", team.id);
      const initialNotes = db.db.prepare("SELECT COUNT(*) AS count FROM notes").get().count;
      const initialFolders = db.db.prepare("SELECT COUNT(*) AS count FROM folders").get().count;
      let resume, started;
      const gate = new Promise((resolve) => {
        resume = resolve;
      });
      const waiting = new Promise((resolve) => {
        started = resolve;
      });
      installBrowserGlobals(t, {
        window: {
          electronAPI: {
            getNoteWriteGuard: async () => invoke("get-note-write-guard"),
            getSpaces: async () => db.getSpaces(),
            getNote: async (id) => db.getNote(id),
            getFolders: async (spaceId) => {
              const folders = db.getFolders(spaceId);
              started();
              await gate;
              return folders;
            },
            createFolder: async (...args) => invoke("db-create-folder", ...args),
            saveNote: async (...args) => invoke("db-save-note", ...args),
            updateNote: async (...args) => invoke("db-update-note", ...args),
          },
        },
      });
      const vite = await createRendererServer(t, {
        mockModules: { "/SyncService.js": "export const syncService = { debouncedPush() {} };" },
      });
      const module = await vite.ssrLoadModule(
        `/services/tools/${operation === "create" ? "createNoteTool" : "updateNoteTool"}.ts`
      );
      const tool = (
        operation === "create" ? module.createCreateNoteTool : module.createUpdateNoteTool
      )({ spaceIds: [team.id] });
      const { executeTool } = await vite.ssrLoadModule("/services/tools/ToolRegistry.ts");
      const controller = new AbortController();
      const execute = tool.execute;
      let underlying;
      tool.execute = (...args) => {
        underlying = execute(...args);
        return underlying;
      };
      const result = executeTool(
        tool,
        {
          id: note.id,
          title: "PRIVATE_ACCOUNT_CANARY",
          content: "PRIVATE_ACCOUNT_CANARY",
          space: team.name,
          folder: "Target",
        },
        { signal: controller.signal }
      );
      await waiting;
      controller.abort();
      joinTeamSpace(db, null, { accountId: "account-b" });
      resume();
      assert.equal((await result).success, false);
      await underlying;
      assert.equal(db.db.prepare("SELECT COUNT(*) AS count FROM notes").get().count, initialNotes);
      assert.equal(
        db.db.prepare("SELECT COUNT(*) AS count FROM folders").get().count,
        initialFolders
      );
      assert.equal(db.getNote(note.id).content, "original");
      assert.equal(
        db.db
          .prepare(
            "SELECT COUNT(*) AS count FROM notes WHERE content LIKE '%PRIVATE_ACCOUNT_CANARY%'"
          )
          .get().count,
        0
      );
    });
  }
}

for (const operation of ["create", "update"]) {
  for (const pauseAt of ["folder", "note"]) {
    for (const boundary of ["account", "generation"]) {
      test(`${operation}_note main rejects ${pauseAt} writes queued across ${boundary} changes`, async (t) => {
        const db = setup(t);
        if (!db) return;
        const { joinTeamSpace } = require("./harness/teamSpace");
        const {
          createRendererServer,
          installBrowserGlobals,
        } = require("../lib/rendererTestHarness");
        const team = joinTeamSpace(db, null, { accountId: "account-a" });
        const note = db.saveNote(
          "Original",
          "original",
          "personal",
          null,
          null,
          null,
          team.id
        ).note;
        const initialNotes = db.db.prepare("SELECT COUNT(*) AS count FROM notes").get().count;
        const initialFolders = db.db.prepare("SELECT COUNT(*) AS count FROM folders").get().count;
        const beforeWrite = async (kind, channel, args) => {
          if (kind === pauseAt) {
            if (boundary === "account") joinTeamSpace(db, null, { accountId: "account-b" });
            else {
              const last = args[args.length - 1];
              const guard = last.writeGuard ?? last;
              guard.authGeneration = 1;
            }
          }
          return invoke(channel, ...args);
        };
        installBrowserGlobals(t, {
          window: {
            electronAPI: {
              getNoteWriteGuard: async () => invoke("get-note-write-guard"),
              getSpaces: async () => db.getSpaces(),
              getNote: async (id) => db.getNote(id),
              getFolders: async (spaceId) => db.getFolders(spaceId),
              createFolder: async (...args) => beforeWrite("folder", "db-create-folder", args),
              saveNote: async (...args) => beforeWrite("note", "db-save-note", args),
              updateNote: async (...args) => beforeWrite("note", "db-update-note", args),
            },
          },
        });
        const vite = await createRendererServer(t, {
          mockModules: { "/SyncService.js": "export const syncService = { debouncedPush() {} };" },
        });
        const module = await vite.ssrLoadModule(
          `/services/tools/${operation === "create" ? "createNoteTool" : "updateNoteTool"}.ts`
        );
        const tool = (
          operation === "create" ? module.createCreateNoteTool : module.createUpdateNoteTool
        )({ spaceIds: [team.id] });
        const { executeTool } = await vite.ssrLoadModule("/services/tools/ToolRegistry.ts");
        const result = await executeTool(
          tool,
          {
            id: note.id,
            title: "PRIVATE_ACCOUNT_CANARY",
            content: "PRIVATE_ACCOUNT_CANARY",
            space: team.name,
            ...(pauseAt === "folder" ? { folder: "PRIVATE_FOLDER_CANARY" } : {}),
          },
          { signal: new AbortController().signal }
        );
        assert.equal(result.success, false);
        assert.equal(
          db.db.prepare("SELECT COUNT(*) AS count FROM notes").get().count,
          initialNotes
        );
        assert.equal(
          db.db.prepare("SELECT COUNT(*) AS count FROM folders").get().count,
          initialFolders
        );
        assert.equal(db.getNote(note.id).content, "original");
        assert.equal(
          db.db
            .prepare(
              "SELECT COUNT(*) AS count FROM notes WHERE content LIKE '%PRIVATE_ACCOUNT_CANARY%'"
            )
            .get().count,
          0
        );
      });
    }
  }
}

test("guarded note/folder writes accept the original signed-in and signed-out account only", async (t) => {
  const db = setup(t);
  if (!db) return;
  for (const accountId of ["owner", null]) {
    db.setActiveAccountId(accountId);
    const guard = await invoke("get-note-write-guard");
    assert.deepEqual(guard, { accountId, authGeneration: 0 });
    const spaceId = db.getPrivateSpaceId();
    const folder = await invoke("db-create-folder", "Guarded folder", spaceId, guard);
    assert.equal(folder.success, true);
    const saved = await invoke(
      "db-save-note",
      "Guarded note",
      "body",
      "personal",
      null,
      null,
      folder.folder.id,
      spaceId,
      null,
      guard
    );
    assert.equal(saved.success, true);
    assert.equal(
      (
        await invoke(
          "db-update-note",
          saved.note.id,
          { content: "updated" },
          { undoable: true, expected: saved.note, writeGuard: guard }
        )
      ).success,
      true
    );
    for (const malformed of [null, {}, { accountId }, { accountId, authGeneration: "3" }]) {
      assert.equal(
        (await invoke("db-create-folder", "Refused", spaceId, malformed)).success,
        false
      );
    }
  }
});
