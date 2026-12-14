const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Installed before database.js and ipcHandlers load, so both see one electron
// whose userData path each test can point at its own directory.
let userDataDir = os.tmpdir();
const handlers = new Map();
const originalLoad = Module._load;
const electronStub = {
  app: {
    getPath: () => userDataDir,
    getAppPath: () => process.cwd(),
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    isReady: () => false,
    on: () => {},
    once: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
    removeHandler: () => {},
    emit: () => {},
  },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
  },
  shell: {},
  dialog: {},
  clipboard: { readText: () => "" },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
  net: { isOnline: () => true },
  session: { defaultSession: {} },
  powerMonitor: { on: () => {}, removeListener: () => {} },
};
Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") return electronStub;
  return originalLoad.call(this, request, parent, isMain);
};
process.env.NODE_ENV = "test";

const DatabaseManager = require("../../src/helpers/database.js");
const IPCHandlers = require("../../src/helpers/ipcHandlers.js");
const { EMBEDDING_DIM } = require("../../src/constants/speakerDetection.json");

const voice = (value) => Buffer.from(new Float32Array(EMBEDDING_DIM).fill(value).buffer);
const valuesOf = (profile) =>
  new Float32Array(
    profile.embedding.buffer,
    profile.embedding.byteOffset,
    profile.embedding.byteLength / 4
  );

function openDb(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-one-on-one-bind-"));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  let db;
  try {
    db = new DatabaseManager();
  } catch (error) {
    const message = String(error?.message || error);
    if (
      message.includes("NODE_MODULE_VERSION") ||
      message.includes("Could not locate the bindings file") ||
      message.includes("ERR_DLOPEN_FAILED") ||
      error?.code === "ERR_DLOPEN_FAILED"
    ) {
      if (process.env.REQUIRE_DB_TESTS) throw error;
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      return null;
    }
    throw error;
  }
  t.after(() => {
    try {
      db.db?.close();
    } catch {
      // an already-closed handle must not mask the test's own failure
    }
  });
  return db;
}

function peopleNamed(db, email) {
  return db.db
    .prepare(
      `SELECT people.id, people.display_name, people.legacy_profile_id
       FROM people
       JOIN person_invite_contacts ON person_invite_contacts.person_id = people.id
       WHERE person_invite_contacts.email = ? AND people.deleted_at IS NULL
       ORDER BY people.display_name`
    )
    .all(email);
}

// The finished-meeting auto-label and the live bind both enroll with
// upsertSpeakerProfile(name, email, embedding) and no profile id. These two
// tests share the process-wide userData path, so they run one at a time.
test.describe("shared-email binds do not blend a second name", { concurrency: 1 }, () => {
  test("a one-to-one auto-label of Dad does not blend into Mom on the same email", async (t) => {
    const db = openDb(t);
    if (!db) return;
    const mom = db.upsertSpeakerProfile("Mom", "family@example.com", voice(1));
    const momEmbedding = Buffer.from(mom.embedding);
    const { note } = db.saveNote("1:1", "", "meeting");
    db.updateNote(note.id, {
      participants: JSON.stringify([
        { displayName: "Me", email: "me@example.com", self: true },
        { displayName: "Dad", email: "family@example.com" },
      ]),
      transcript: JSON.stringify([{ source: "system", speaker: "speaker_0", text: "hello" }]),
    });
    db.saveNoteSpeakerEmbeddings(note.id, { speaker_0: voice(0) });

    const autoLabel = Object.assign(Object.create(IPCHandlers.prototype), {
      databaseManager: db,
      _retroactiveMapping() {},
    });
    autoLabel._tryAutoLabelOneOnOne(note.id);
    await new Promise((resolve) => setImmediate(resolve));

    const momAfter = db.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(mom.id);
    assert.equal(momAfter.display_name, "Mom");
    assert.equal(momAfter.sample_count, 1);
    assert.deepEqual(Buffer.from(momAfter.embedding), momEmbedding);
    const profiles = db.db
      .prepare("SELECT id, display_name, sample_count FROM speaker_profiles ORDER BY display_name")
      .all();
    assert.deepEqual(
      profiles.map((profile) => profile.display_name),
      ["Dad", "Mom"]
    );
    const dad = profiles.find((profile) => profile.display_name === "Dad");
    assert.equal(dad.sample_count, 1);
    assert.notEqual(dad.id, mom.id);
    assert.deepEqual(
      [
        ...new Set(
          valuesOf(db.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(dad.id))
        ),
      ],
      [0]
    );
    assert.deepEqual(
      peopleNamed(db, "family@example.com").map((person) => person.display_name),
      ["Dad", "Mom"]
    );
    const mapping = db.getSpeakerMappings(note.id);
    assert.deepEqual(
      mapping.map((row) => [row.speaker_id, row.profile_id, row.display_name]),
      [["speaker_0", dad.id, "Dad"]]
    );
  });

  function anything() {
    return new Proxy(function callable() {}, {
      get: (_target, prop) => {
        if (prop === Symbol.toPrimitive || prop === "toString") return () => "";
        if (prop === "then") return undefined;
        return anything();
      },
      apply: () => anything(),
    });
  }

  test("set-speaker-mapping Dad onto Mom's email does not blend Mom's voice", async (t) => {
    const db = openDb(t);
    if (!db) return;
    const mom = db.upsertSpeakerProfile("Mom", "family@example.com", voice(1));
    const momEmbedding = Buffer.from(mom.embedding);
    const { note } = db.saveNote("Label", "", "meeting");
    db.saveNoteSpeakerEmbeddings(note.id, { speaker_0: voice(0) });

    const target = {
      _activeMeetingNoteId: null,
      databaseManager: db,
      _retroactiveMapping() {},
    };
    IPCHandlers.prototype.setupHandlers.call(
      new Proxy(target, {
        get: (receiver, prop) => (prop in receiver ? receiver[prop] : anything()),
      })
    );

    const result = await handlers.get("set-speaker-mapping")(
      {},
      note.id,
      "speaker_0",
      "Dad",
      "family@example.com"
    );

    assert.notEqual(result.profileId, mom.id);
    const momAfter = db.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(mom.id);
    assert.equal(momAfter.display_name, "Mom");
    assert.equal(momAfter.sample_count, 1);
    assert.deepEqual(Buffer.from(momAfter.embedding), momEmbedding);
    const dad = db.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(result.profileId);
    assert.equal(dad.display_name, "Dad");
    assert.equal(dad.sample_count, 1);
    assert.deepEqual([...new Set(valuesOf(dad))], [0]);
    assert.deepEqual(
      peopleNamed(db, "family@example.com").map((person) => person.display_name),
      ["Dad", "Mom"]
    );
  });
});
