const test = require("node:test");
const assert = require("node:assert/strict");

const load = async () => {
  const mod = await import("../../src/helpers/peoplePresent.js");
  return mod.parsePeoplePresent ? mod : mod.default;
};

const DAD = "11111111-1111-4111-8111-111111111111";
const MOM = "22222222-2222-4222-8222-222222222222";

test("parsePeoplePresent keeps person ids and names and drops the rest", async () => {
  const { parsePeoplePresent } = await load();
  assert.deepEqual(
    parsePeoplePresent(
      JSON.stringify([
        { personId: DAD, name: " Dad " },
        { personId: DAD, name: "Dad again" },
        { personId: "not-a-person", name: "Nope" },
        { personId: MOM, name: "" },
        { name: "No id" },
        { personId: MOM, name: "Mom" },
      ])
    ),
    [
      { personId: DAD, name: "Dad" },
      { personId: MOM, name: "Mom" },
    ]
  );
  assert.deepEqual(parsePeoplePresent(null), []);
  assert.deepEqual(parsePeoplePresent("not json"), []);
});

test("a transcript with person ids becomes people_present, and one without leaves the stored names", async () => {
  const { peoplePresentFromTranscript } = await load();
  const transcript = JSON.stringify([
    { personId: DAD, speakerName: "Dad", text: "hi" },
    { personId: MOM, speakerName: "  Mom ", text: "hello" },
    { speakerName: "Speaker 3", text: "no id" },
    { personId: DAD, speakerName: "Daddy", text: "later" },
  ]);
  assert.equal(
    peoplePresentFromTranscript(transcript, null),
    JSON.stringify([
      { personId: DAD, name: "Daddy" },
      { personId: MOM, name: "Mom" },
    ])
  );
  assert.equal(
    peoplePresentFromTranscript(JSON.stringify([{ speakerName: "Dad", text: "hi" }]), "[]"),
    null
  );
});

test("a same-length rename past the hash prefix marks the summary stale", async () => {
  const { summaryContentHash, summaryHashIfHiddenChange } = await load();
  const content = "";
  const previous = `${"x".repeat(80)}Mom`;
  const next = `${"x".repeat(80)}Dad`;
  const stored = summaryContentHash(`${content}\n${previous}`);
  assert.equal(summaryContentHash(`${content}\n${next}`), stored);
  assert.equal(
    summaryHashIfHiddenChange({
      storedHash: stored,
      enhancedContent: "summary",
      content,
      previousTranscript: previous,
      nextTranscript: next,
    }),
    `${stored}\nstale`
  );
  assert.equal(
    summaryHashIfHiddenChange({
      storedHash: stored,
      enhancedContent: "summary",
      content,
      previousTranscript: previous,
      nextTranscript: `${previous}!`,
    }),
    undefined
  );
});

test("readPeoplePresentField rejects a list that is not person ids and names", async () => {
  const { readPeoplePresentField } = await load();
  assert.deepEqual(readPeoplePresentField([{ personId: DAD, name: "Dad" }]), [
    { personId: DAD, name: "Dad" },
  ]);
  assert.throws(() => readPeoplePresentField([{ personId: DAD }]), /invalid_note_fields/);
  assert.throws(() => readPeoplePresentField("Dad"), /invalid_note_fields/);
});
