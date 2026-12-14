// Speaker budget (#78), shared by live identification and post-call diarization.
//
// Invite contacts, and the people already linked under them, are a floor.
// They are not a hard fold ceiling. Voices above that floor are held. Until
// the household harness records a measured over-cap bar (#83), those voices
// stay held: the live gate does not auto-promote them, and post-call
// clustering does not fold them away for lack of invite rows.
//
// An explicit stepper stays exact. Hearing more people than that count raises
// a light cue. It does not replace the number the user set. The fold ceiling
// never drops below voices already confirmed unless the stepper itself is
// explicit.
//
// A room is not a person. A room on the invite never makes the meeting
// one-to-one, so the one human beside it is not auto-labeled.
//
// Hard ceiling is MAX_SPEAKER_COUNT (the note taker plus MAX_SPEAKER_COUNT - 1
// remote voices). Overflow past that ceiling stays unnamed: live
// identification folds the extra voice onto the nearest speaker without
// writing it into that speaker's centroid, and post-call clustering folds it
// the same way. Those lines do not get their own label or a voice sample.

const { MAX_SPEAKER_COUNT } = require("../constants/speakerDetection.json");
const { isRoomContact } = require("./speakerIdentity.js");
const { allowOverCapPromotion } = require("./speakerIdentityThresholds");

const MAX_REMOTE_SPEAKERS = MAX_SPEAKER_COUNT - 1;

function uniqueIds(ids) {
  const out = [];
  const seen = new Set();
  for (const id of ids || []) {
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function partitionInvite(inviteContacts) {
  const humans = [];
  let hasRoom = false;
  for (const contact of inviteContacts || []) {
    if (!contact || contact.self === true) continue;
    if (isRoomContact(contact)) {
      hasRoom = true;
      continue;
    }
    humans.push(contact);
  }
  return { humans, hasRoom };
}

/**
 * @param {{
 *   mode?: "explicit" | "invite" | "auto",
 *   expectedCount?: number | null,
 *   inviteContacts?: Array<object>,
 *   knownPeople?: string[],
 *   confirmedRemote?: number,
 *   remoteVoices?: number | null,
 * }} [input]
 */
function resolveSpeakerBudget({
  mode = "invite",
  expectedCount = null,
  inviteContacts = [],
  knownPeople = [],
  confirmedRemote = 0,
  remoteVoices = null,
} = {}) {
  const explicit = mode === "explicit";
  const auto = mode === "auto";
  const { humans, hasRoom } = partitionInvite(inviteContacts);
  const known = uniqueIds(knownPeople);
  const confirmed = Math.max(0, Math.floor(Number(confirmedRemote) || 0));
  const storedRemote =
    expectedCount == null ? 0 : Math.max(0, Math.floor(Number(expectedCount) || 0) - 1);

  // People linked under an invite address raise the floor above the contact
  // count, so a household on one email is not folded into one voice.
  const fromContacts = Math.max(humans.length, known.length);
  const inviteRemoteFloor = fromContacts > 0 ? fromContacts : storedRemote;
  let remoteFloor = 0;
  if (explicit) {
    remoteFloor = Math.max(1, storedRemote || 1);
  } else if (auto) {
    // No invite prior. Every voice under the hard ceiling may be confirmed.
    remoteFloor = MAX_REMOTE_SPEAKERS;
  } else {
    remoteFloor = inviteRemoteFloor;
  }

  // Explicit stepper folds at its own count, even below voices already
  // confirmed. Invite and automatic fold only at the hard ceiling, so a voice
  // already confirmed is never folded away for lack of invite rows.
  const foldCeiling = explicit
    ? Math.min(remoteFloor, MAX_REMOTE_SPEAKERS)
    : Math.min(MAX_REMOTE_SPEAKERS, Math.max(MAX_REMOTE_SPEAKERS, confirmed));

  const heard =
    remoteVoices == null ? confirmed : Math.max(0, Math.floor(Number(remoteVoices) || 0));
  // Invite prior is the floor, which already includes people linked under one
  // address. Counting only the contact would cue a household's second voice.
  const prior = explicit ? Math.max(1, storedRemote || 1) : auto ? null : remoteFloor;
  const undercountCue = prior != null && heard > prior;

  const oneHuman = humans.length === 1;
  const stepperAllowsOneToOne = !explicit || (expectedCount != null && expectedCount <= 2);
  // Two people already linked under one household address are not one voice.
  const household = known.length > 1;
  const oneToOne =
    !hasRoom &&
    !household &&
    oneHuman &&
    stepperAllowsOneToOne &&
    (remoteVoices == null || remoteVoices <= 1);
  const autoLabel = oneToOne && (remoteVoices == null || remoteVoices === 1);

  return {
    mode: explicit ? "explicit" : auto ? "auto" : "invite",
    remoteFloor: explicit ? Math.min(remoteFloor, MAX_REMOTE_SPEAKERS) : remoteFloor,
    foldCeiling,
    gated: foldCeiling > 1,
    overCapPromotion: allowOverCapPromotion() ? "promote" : "hold",
    undercountCue,
    hasRoom,
    oneToOne,
    autoLabel,
    hardCeiling: MAX_SPEAKER_COUNT,
    // Past MAX_SPEAKER_COUNT the extra voice is folded and stays unnamed.
    overflow: "unnamed-fold",
  };
}

module.exports = {
  MAX_REMOTE_SPEAKERS,
  resolveSpeakerBudget,
};
