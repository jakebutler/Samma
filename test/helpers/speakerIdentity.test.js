const test = require("node:test");
const assert = require("node:assert/strict");

const {
  isRoomContact,
  preferredPersonIdsForInvite,
} = require("../../src/helpers/speakerIdentity.js");

const mom = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const dad = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const guest = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

test("a resource flag or a resource domain is a room, and a manual row is not", () => {
  assert.equal(isRoomContact({ email: "ada@example.com", resource: true }), true);
  assert.equal(isRoomContact({ email: "ada@example.com", type: "resource" }), true);
  assert.equal(isRoomContact("board@resource.calendar.google.com"), true);
  assert.equal(isRoomContact({ email: "holidays@group.calendar.google.com" }), true);
  assert.equal(isRoomContact({ email: "ada@example.com" }), false);
  assert.equal(isRoomContact({ email: "ada@example.com", source: "manual" }), false);
  assert.equal(
    isRoomContact({
      email: "board@resource.calendar.google.com",
      source: "manual",
    }),
    false
  );
  assert.equal(
    isRoomContact({
      email: "board@resource.calendar.google.com",
      source: "manual",
      resource: true,
    }),
    true
  );
  assert.equal(isRoomContact(null), false);
});

test("preferred people are those linked to non-room invite emails", () => {
  const ids = preferredPersonIdsForInvite(
    [
      { email: "Family@Example.com" },
      { email: "board@resource.calendar.google.com", resource: true },
    ],
    [
      { personId: mom, email: "family@example.com" },
      { personId: dad, email: "family@example.com" },
      { personId: guest, email: "board@resource.calendar.google.com" },
      { personId: mom, email: "family@example.com" },
    ]
  );
  assert.deepEqual(ids, { strong: [mom, dad], weak: [guest] });
});

test("a person linked to both a household email and a room stays preferred", () => {
  const ids = preferredPersonIdsForInvite(
    [{ email: "family@example.com" }, { email: "board@resource.calendar.google.com" }],
    [
      { personId: guest, email: "board@resource.calendar.google.com" },
      { personId: guest, email: "family@example.com" },
    ]
  );
  assert.deepEqual(ids, { strong: [guest], weak: [] });
});
