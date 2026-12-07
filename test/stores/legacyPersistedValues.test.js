const test = require("node:test");
const assert = require("node:assert/strict");

const {
  migrateLegacyPersistedValues,
  rewriteLegacyPersistedValues,
} = require("../../src/stores/legacyPersistedValues");

// Minimal localStorage stand-in backed by a Map.
function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    get length() {
      return map.size;
    },
    key: (index) => Array.from(map.keys())[index] ?? null,
    dump: () => Object.fromEntries(map),
  };
}

test("rewriteLegacyPersistedValues rewrites the pre-rename mode and template values", () => {
  const storage = fakeStorage({
    transcriptionMode: "openwhispr",
    cloudMode: "openwhispr",
    chatAgentMode: "openwhispr-cloud",
    noteFormattingMode: "notes.actions.builtin.gransperStandup",
    cleanupMode: "cleanup",
    agentName: "Samma",
  });

  const rewritten = rewriteLegacyPersistedValues(storage);
  assert.equal(rewritten, 4);
  assert.deepEqual(storage.dump(), {
    transcriptionMode: "samma",
    cloudMode: "samma",
    chatAgentMode: "samma-cloud",
    noteFormattingMode: "notes.actions.builtin.sammaStandup",
    cleanupMode: "cleanup",
    agentName: "Samma",
  });
});

test("migrateLegacyPersistedValues runs once and then leaves storage alone", () => {
  const storage = fakeStorage({ dictationAgentMode: "openwhispr" });

  assert.equal(migrateLegacyPersistedValues(storage), 1);
  assert.equal(storage.getItem("dictationAgentMode"), "samma");
  assert.equal(storage.getItem("legacyPersistedValuesMigrated"), "true");

  // A later release writing the legacy form back (or a test fixture) is not
  // re-swept: the one-time flag keeps startup side effects bounded.
  storage.setItem("dictationAgentMode", "openwhispr");
  assert.equal(migrateLegacyPersistedValues(storage), 0);
  assert.equal(storage.getItem("dictationAgentMode"), "openwhispr");
});
