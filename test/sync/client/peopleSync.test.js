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
const {
  CORRECTION_UNDO_MS,
  countsTowardPrototype,
  embeddingToBuffer,
} = require("../../../src/helpers/voiceLedger");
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
function hasEmbeddingVector(value) {
  if (Array.isArray(value)) {
    if (value.length > 16 && value.every((item) => typeof item === "number")) return true;
    return value.some(hasEmbeddingVector);
  }
  if (value && typeof value === "object") return Object.values(value).some(hasEmbeddingVector);
  return false;
}
function syncTablesHoldEmbedding(db) {
  const texts = [];
  for (const row of db.prepare("SELECT snapshot FROM sync_history").all()) texts.push(row.snapshot);
  for (const row of db.prepare("SELECT request_bytes, items FROM sync_ops").all()) {
    texts.push(row.request_bytes, row.items);
  }
  return texts.some((text) => text && hasEmbeddingVector(JSON.parse(text)));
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

test("a pulled person tombstone purges the other device's samples and note evidence", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "forget-local-a");
  if (!a) return;
  const b = mac(t, server, "forget-local-b");
  const person = a.db.createPerson({
    displayName: "Dad",
    email: "dad-local@home.test",
    source: "manual",
  });
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const n = note(b, "b-only");
  const evidenceId = id("b-evidence");
  const embedding = embeddingToBuffer(ones());
  b.db.replaceVoiceEvidence(n.localId, "session-b", [
    {
      id: evidenceId,
      noteId: n.localId,
      sessionId: "session-b",
      startMs: 0,
      endMs: 2000,
      clusterId: "speaker_1",
      embedding,
      embeddingVersion: EMBEDDING_VERSION,
      source: "mic",
    },
  ]);
  b.db.saveNoteSpeakerEmbeddings(n.localId, { speaker_1: embedding });
  b.db.db
    .prepare("UPDATE notes SET transcript=?, people_present=? WHERE id=?")
    .run(
      JSON.stringify([{ id: "line-1", text: "hi", speakerName: "Dad", personId: person.id }]),
      JSON.stringify([{ personId: person.id, displayName: "Dad" }]),
      n.localId
    );
  const recorded = b.db._voiceLedger().recordSample({
    personId: person.id,
    evidenceKey: evidenceId,
    noteId: n.localId,
    speakerId: "speaker_1",
    source: "user_voice",
    embedding: ones(),
    now: quietPast(),
  });
  assert.equal(recorded.recorded, true);
  assert.equal(b.db.listVoiceEvidence(n.localId).length, 1);
  a.db.forgetPerson(person.id);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.ok(b.db.db.prepare("SELECT deleted_at FROM people WHERE id=?").get(person.id).deleted_at);
  assert.equal(b.db._voiceLedger().liveSamples(person.id).length, 0);
  assert.equal(
    b.db.db.prepare("SELECT COUNT(*) AS n FROM voice_samples WHERE person_id=?").get(person.id).n,
    0
  );
  assert.equal(b.db.listVoiceEvidence(n.localId).length, 0);
  assert.equal(b.db.getNoteSpeakerEmbeddings(n.localId).length, 0);
  const transcript = JSON.parse(
    b.db.db.prepare("SELECT transcript FROM notes WHERE id=?").get(n.localId).transcript
  );
  assert.equal(transcript[0].speakerName, "Dad");
  assert.equal(Object.hasOwn(transcript[0], "personId"), false);
  assert.equal(
    b.db.db.prepare("SELECT people_present FROM notes WHERE id=?").get(n.localId).people_present,
    null
  );
});

test("a sample waiting out undo is not uploaded after the person is forgotten", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "undo-upload-a");
  if (!a) return;
  const b = mac(t, server, "undo-upload-b");
  setPolicy(server, [a, b], { syncVoiceSamples: true });
  const person = a.db.createPerson({
    displayName: "Dad",
    email: "dad-wait@home.test",
    source: "manual",
  });
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const waiting = b.db._voiceLedger().recordSample({
    personId: person.id,
    evidenceKey: "waiting-undo",
    source: "user_voice",
    embedding: ones(),
    now: Date.now(),
  });
  assert.equal(waiting.recorded, true);
  assert.equal((await b.engine.syncUntilQuiet()).status, "outbound_held");
  a.db.forgetPerson(person.id);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(
    b.db.db.prepare("SELECT COUNT(*) AS n FROM voice_samples WHERE person_id=?").get(person.id).n,
    0
  );
  b.db.db
    .prepare(
      `INSERT INTO voice_samples (
         id, person_id, evidence_key, embedding, embedding_version, provenance, polarity, created_at
       ) VALUES (?, ?, 'late-sample', ?, ?, 'user_voice', 'positive', ?)`
    )
    .run(id("late-sample"), person.id, embeddingToBuffer(ones()), EMBEDDING_VERSION, quietPast());
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(samplesOn(server).length, 0);
});

test("undo restores a synced sample whose retirement window has not elapsed", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "retire-undo");
  if (!a) return;
  setPolicy(server, [a], { syncVoiceSamples: true });
  const dad = a.db.createPerson({
    displayName: "Dad",
    email: "dad-retire@home.test",
    source: "manual",
  });
  const mom = a.db.createPerson({
    displayName: "Mom",
    email: "mom-retire@home.test",
    source: "manual",
  });
  const recorded = record(a, dad.id, "dad-voice");
  assert.equal(recorded.recorded, true);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  const sampleId = a.db.db
    .prepare("SELECT id FROM voice_samples WHERE evidence_key=? AND retired_at IS NULL")
    .get("dad-voice").id;
  assert.equal(
    samplesOn(server).some((item) => item.id === sampleId),
    true
  );
  const moved = a.db._voiceLedger().applyUserCorrection({
    source: "user_voice",
    winnerPersonId: mom.id,
    loserPersonId: dad.id,
    evidenceKeys: ["dad-voice"],
    additions: [
      {
        evidenceKey: "dad-voice",
        embedding: ones(),
        provenance: "user_voice",
        personId: mom.id,
      },
    ],
    now: Date.now(),
  });
  assert.equal(moved.recorded, true);
  assert.equal((await a.engine.syncUntilQuiet()).status, "outbound_held");
  assert.equal(
    samplesOn(server).some((item) => item.id === sampleId),
    true
  );
  assert.ok(
    a.db.db.prepare("SELECT retired_at FROM voice_samples WHERE id=?").get(sampleId).retired_at
  );
  assert.equal(a.db.undoVoiceCorrection(moved.correctionId, Date.now()).undone, true);
  assert.equal(
    a.db.db.prepare("SELECT retired_at FROM voice_samples WHERE id=?").get(sampleId).retired_at,
    null
  );
  assert.equal((await a.engine.syncUntilQuiet()).status, "outbound_held");
  assert.equal(
    samplesOn(server).some((item) => item.id === sampleId && !item.deleted),
    true
  );
});

test("forgetting a person redacts sample embeddings from sync history and ops", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "scrub-a");
  if (!a) return;
  const b = mac(t, server, "scrub-b");
  setPolicy(server, [a, b], { syncVoiceSamples: true });
  const person = a.db.createPerson({
    displayName: "Dad",
    email: "dad-scrub@home.test",
    source: "manual",
  });
  const voice = new Float32Array(EMBEDDING_DIM);
  voice[0] = 0.125;
  voice[1] = 0.875;
  record(a, person.id, "scrub-me", { embedding: voice });
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(syncTablesHoldEmbedding(a.db.db), true);
  assert.equal(syncTablesHoldEmbedding(b.db.db), true);
  a.db.forgetPerson(person.id);
  assert.equal(syncTablesHoldEmbedding(a.db.db), false);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(syncTablesHoldEmbedding(a.db.db), false);
  assert.equal(syncTablesHoldEmbedding(b.db.db), false);
  assert.equal(samplesOn(server).length, 0);
});

test("a forgotten person's sample tombstones still push after sample sync is turned off", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "pause-delete");
  if (!a) return;
  setPolicy(server, [a], { syncVoiceSamples: true });
  const person = a.db.createPerson({
    displayName: "Dad",
    email: "dad-pause@home.test",
    source: "manual",
  });
  record(a, person.id, "uploaded-then-off");
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(samplesOn(server).length, 1);
  setPolicy(server, [a], { syncVoiceSamples: false });
  a.db.forgetPerson(person.id);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(samplesOn(server).length, 0);
});

test("a sample sent but not yet acknowledged is tombstoned after its person is forgotten", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "inflight-forget");
  if (!a) return;
  setPolicy(server, [a], { syncVoiceSamples: true });
  const person = a.db.createPerson({
    displayName: "Dad",
    email: "dad-inflight@home.test",
    source: "manual",
  });
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  const recorded = record(a, person.id, "inflight-sample");
  assert.equal(recorded.recorded, true);
  server.injectFault("lose_reply", "push");
  assert.equal((await a.engine.pushOnce()).status, "network");
  assert.equal(samplesOn(server).length, 1);
  const sent = a.db.db
    .prepare("SELECT state, request_hash, request_bytes FROM sync_ops WHERE state='sent'")
    .get();
  assert.equal(sent.state, "sent");
  assert.equal(hasEmbeddingVector(JSON.parse(sent.request_bytes)), true);
  a.db.forgetPerson(person.id);
  const kept = a.db.db
    .prepare("SELECT state, request_hash, request_bytes FROM sync_ops WHERE state<>'done'")
    .get();
  assert.equal(kept.state, "sent");
  assert.equal(kept.request_hash, sent.request_hash);
  assert.equal(kept.request_bytes, sent.request_bytes);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(samplesOn(server).length, 0);
  const tombstone = [...server.items.values()].find((item) => item.entity === "voice_sample");
  assert.equal(tombstone.deleted, true);
  assert.equal(syncTablesHoldEmbedding(a.db.db), false);
});
