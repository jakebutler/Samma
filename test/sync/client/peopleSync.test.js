const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

let userDataDir;
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "electron")
    return {
      app: { getPath: () => userDataDir, getAppPath: () => process.cwd(), isReady: () => false },
    };
  return originalLoad.call(this, request, parent, isMain);
};
process.env.NODE_ENV = "test";

const DatabaseManager = require("../../../src/helpers/database");
const { createSyncEngine } = require("../../../src/helpers/sync/engine");
const { FakeServer } = require("../fakeServer");
const { uuidv5 } = require("../../../src/helpers/sync/ids");
const { sha256 } = require("../../../src/helpers/sync/canonicalJson");
const {
  EMBEDDING_DIM,
  EMBEDDING_VERSION,
} = require("../../../src/constants/speakerDetection.json");
const { CORRECTION_UNDO_MS, countsTowardPrototype } = require("../../../src/helpers/voiceLedger");
const editions = require("../../../src/helpers/sync/adapters/transcriptEdition");

const LIBRARY = "10000000-0000-4000-8000-000000000001";
const NOW = "2026-12-14T00:00:00.000Z";
const id = (key) => uuidv5(LIBRARY, key);
const ones = () => new Float32Array(EMBEDDING_DIM).fill(1);
const quietPast = () => Date.now() - CORRECTION_UNDO_MS - 1000;

function database(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-people-sync-"));
  const directory = userDataDir;
  try {
    const probe = new (require("better-sqlite3"))(":memory:");
    probe.close();
  } catch (error) {
    if (/NODE_MODULE_VERSION|Could not locate the bindings file/.test(error.message)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      fs.rmSync(directory, { recursive: true, force: true });
      return null;
    }
    throw error;
  }
  const db = new DatabaseManager();
  t.after(() => {
    if (db.db.open) db.db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return db;
}
function mac(t, server, name) {
  const db = database(t);
  if (!db) return null;
  const binding = {
    library_id: server.libraryId,
    instance_id: server.instanceId,
    epoch: server.epoch,
    device_id: id(`device:${name}`),
    writer_id: id(`writer:${name}`),
  };
  const engine = createSyncEngine({
    db,
    transport: server.transport({ deviceId: binding.device_id }),
    binding,
    now: () => NOW,
  });
  return { db, engine, binding };
}
function note(mac, key = "note") {
  const itemId = id(key);
  const result = mac.db.db
    .prepare(
      "INSERT INTO notes(title,content,client_note_id,space_id,created_at,updated_at) VALUES (?,?,?,?,?,?)"
    )
    .run("Meeting", "Body", itemId, mac.db.getPrivateSpaceId(), NOW, NOW);
  return { id: itemId, localId: Number(result.lastInsertRowid) };
}
function setPolicy(server, macs, policy, backend = {}) {
  server.policy = policy;
  server.policyRev = 1;
  for (const mac of macs) {
    mac.db.db
      .prepare("UPDATE sync_binding SET policy=?, policy_rev=1, backend=?")
      .run(JSON.stringify(policy), JSON.stringify(backend));
  }
}
function samplesOn(server) {
  return [...server.items.values()].filter(
    (item) => item.entity === "voice_sample" && !item.deleted
  );
}
function record(mac, personId, evidenceKey, extra = {}) {
  return mac.db._voiceLedger().recordSample({
    personId,
    evidenceKey,
    source: "user_voice",
    embedding: ones(),
    now: quietPast(),
    ...extra,
  });
}

test("people, invite links and transcript personId sync while voice samples stay on the device", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "names-a");
  if (!a) return;
  const b = mac(t, server, "names-b");
  const person = a.db.createPerson({
    displayName: "Dad",
    email: "dad@home.test",
    source: "manual",
  });
  const n = note(a);
  const local = [
    {
      id: "line-1",
      text: "hello",
      speaker: "spk0",
      speakerName: "Dad",
      personId: person.id,
      suggestedProfileId: 7,
      embedding: [1, 2, 3],
      profile_id: 4,
    },
  ];
  assert.ok(a.db.updateNote(n.localId, { transcript: JSON.stringify(local) }).success);
  record(a, person.id, "evidence-dad");
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");

  const remote = b.db.db
    .prepare("SELECT display_name, deleted_at FROM people WHERE id=?")
    .get(person.id);
  assert.equal(remote.display_name, "Dad");
  assert.equal(remote.deleted_at, null);
  assert.equal(
    b.db.db.prepare("SELECT email FROM person_invite_contacts WHERE person_id=?").get(person.id)
      .email,
    "dad@home.test"
  );
  const editionId = server.items.get(n.id).fields.transcript_edition;
  const edition = server.items.get(editionId);
  assert.equal(edition.fields.format_version, 2);
  const blob = server.blobs.get(edition.fields.blob.$blob).chunks.get(0).toString();
  assert.equal(blob.includes(person.id), true);
  assert.equal(blob.includes("suggestedProfileId"), false);
  assert.equal(blob.includes("embedding"), false);
  assert.equal(sha256(Buffer.from(blob)), edition.fields.blob.$blob);
  const pulled = JSON.parse(
    b.db.db.prepare("SELECT transcript FROM notes WHERE client_note_id=?").get(n.id).transcript
  );
  assert.equal(pulled[0].personId, person.id);
  assert.equal(pulled[0].speakerName, "Dad");
  assert.equal(Object.hasOwn(pulled[0], "suggestedProfileId"), false);
  assert.equal(samplesOn(server).length, 0);
  assert.equal(b.db._voiceLedger().liveSamples(person.id).length, 0);
  assert.equal(JSON.parse(a.db.getNote(n.localId).transcript)[0].suggestedProfileId, 7);
});

test("an older reader parks format 2 and this reader parks a newer format without wiping", async (t) => {
  assert.equal(editions.transcriptFormatDecision(2, 1), "park");
  const server = new FakeServer();
  const a = mac(t, server, "park-a");
  if (!a) return;
  const b = mac(t, server, "park-b");
  const n = note(a);
  assert.ok(
    a.db.updateNote(n.localId, {
      transcript: JSON.stringify([{ id: "line-1", text: "kept", speakerName: "Ada" }]),
    }).success
  );
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const before = b.db.db
    .prepare("SELECT transcript FROM notes WHERE client_note_id=?")
    .get(n.id).transcript;
  const current = server.items.get(server.items.get(n.id).fields.transcript_edition);
  const futureId = id("format-3");
  server.commit({
    id: futureId,
    entity: "transcript_edition",
    fields: { ...current.fields, format_version: 3 },
    field_revs: Object.fromEntries(editions.FIELDS.map((field) => [field, 1])),
    lifecycle_rev: 1,
    deleted: false,
  });
  const noteItem = structuredClone(server.items.get(n.id));
  noteItem.fields = { ...noteItem.fields, transcript_edition: futureId };
  noteItem.field_revs = { ...noteItem.field_revs, transcript_edition: server.lastSeq + 1 };
  server.commit(noteItem);
  const result = await b.engine.syncUntilQuiet();
  assert.equal(result.status, "inbox_pending");
  assert.equal(result.inboxReasons.unsupported_transcript_format, 1);
  assert.equal(
    b.db.db.prepare("SELECT transcript FROM notes WHERE client_note_id=?").get(n.id).transcript,
    before
  );
});

test("syncVoiceSamples must be true, waits out the undo window, and cloud never uploads", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "hold");
  if (!a) return;
  const person = a.db.createPerson({
    displayName: "Mom",
    email: "mom@home.test",
    source: "manual",
  });
  const held = a.db._voiceLedger().recordSample({
    personId: person.id,
    evidenceKey: "undo-me",
    source: "user_voice",
    embedding: ones(),
    now: Date.now(),
  });
  setPolicy(server, [a], { syncVoiceSamples: true });
  const heldSync = await a.engine.syncUntilQuiet();
  assert.equal(heldSync.status, "outbound_held");
  assert.equal(heldSync.heldReasons.undo_window, 1);
  assert.equal(samplesOn(server).length, 0);
  assert.equal(a.db.undoVoiceCorrection(held.correctionId, Date.now()).undone, true);
  a.db.db
    .prepare("UPDATE voice_samples SET created_at=? WHERE person_id=?")
    .run(quietPast(), person.id);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(samplesOn(server).length, 0);

  const kept = record(a, person.id, "after-window");
  assert.equal(kept.recorded, true);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(samplesOn(server).length, 1);
  assert.equal(samplesOn(server)[0].fields.embedding_version, EMBEDDING_VERSION);

  setPolicy(server, [a], { syncVoiceSamples: true }, { mode: "cloud" });
  record(a, person.id, "cloud-stays");
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(
    samplesOn(server).filter((item) => item.fields.evidence_key === "cloud-stays").length,
    0
  );
});

test("sample sync unions immutable samples, keeps other embedding versions, and tombstones a forget", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "union-a");
  if (!a) return;
  const b = mac(t, server, "union-b");
  setPolicy(server, [a, b], { syncVoiceSamples: true });
  const person = a.db.createPerson({
    displayName: "Dad",
    email: "dad@home.test",
    source: "manual",
  });
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const n = note(a, "spoken");
  a.db.db
    .prepare("UPDATE notes SET transcript=? WHERE id=?")
    .run(
      JSON.stringify([{ id: "line-1", text: "hi", speakerName: "Dad", personId: person.id }]),
      n.localId
    );
  record(a, person.id, "from-a");
  record(a, person.id, "other-version", { embeddingVersion: EMBEDDING_VERSION + 1 });
  const localPerson = b.db.db.prepare("SELECT id FROM people WHERE id=?").get(person.id);
  assert.ok(localPerson);
  b.db._voiceLedger().recordSample({
    personId: person.id,
    evidenceKey: "from-b",
    source: "user_voice",
    embedding: ones(),
    now: quietPast(),
  });
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  await a.engine.syncUntilQuiet();

  for (const device of [a, b]) {
    const keys = device.db
      ._voiceLedger()
      .liveSamples(person.id)
      .map((sample) => sample.evidenceKey)
      .sort();
    assert.deepEqual(keys, ["from-a", "from-b", "other-version"]);
    const other = device.db
      ._voiceLedger()
      .liveSamples(person.id)
      .find((sample) => sample.evidenceKey === "other-version");
    assert.equal(countsTowardPrototype(other), false);
    assert.equal(
      device.db
        ._voiceLedger()
        .liveSamples(person.id)
        .some((sample) => countsTowardPrototype(sample)),
      true
    );
  }
  a.db.forgetPerson(person.id);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(b.db._voiceLedger().liveSamples(person.id).length, 0);
  assert.ok(b.db.db.prepare("SELECT deleted_at FROM people WHERE id=?").get(person.id).deleted_at);
  assert.equal(samplesOn(server).length, 0);
  const transcript = JSON.parse(
    b.db.db.prepare("SELECT transcript FROM notes WHERE client_note_id=?").get(n.id).transcript
  );
  assert.equal(transcript[0].speakerName, "Dad");
  assert.equal(Object.hasOwn(transcript[0], "personId"), false);
});
