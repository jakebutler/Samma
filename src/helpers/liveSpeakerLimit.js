const { MAX_SPEAKER_COUNT } = require("../constants/speakerDetection.json");
const { resolveSpeakerBudget } = require("./speakerBudget");

// The count includes the user, who is never a remote speaker. The budget's
// fold ceiling is what live identification may fold at. Invite counts are a
// floor: extra voices are held, not folded, until the hard ceiling.

/**
 * Decides how many remote speakers live identification may fold at, and
 * whether a new voice must pass the confidence gate.
 *
 * - explicit (stepper): the user's number is exact, even below speakers found.
 *   Hearing more raises a cue and does not change the number.
 * - invite: contacts and known people under them are a floor. Over-cap voices
 *   are held. The fold ceiling is the hard maximum.
 * - auto (no count): the most the app supports, and the gate is on.
 *
 * @param {{ expectedCount: number, explicit?: boolean, auto?: boolean, inviteContacts?: object[], knownPeople?: string[], remoteVoices?: number }} config
 * @param {number} [confirmedCount] remote speakers already confirmed
 * @returns {{ maxSpeakers: number, gated: boolean, floor: number, overCap: "hold" | "promote", undercountCue: boolean, oneToOne: boolean, autoLabel: boolean }}
 */
function resolveLiveSpeakerLimit(config, confirmedCount = 0) {
  const mode = config.explicit ? "explicit" : config.auto ? "auto" : "invite";
  const budget = resolveSpeakerBudget({
    mode,
    expectedCount: config.expectedCount,
    inviteContacts: config.inviteContacts,
    knownPeople: config.knownPeople,
    confirmedRemote: confirmedCount,
    remoteVoices: config.remoteVoices,
  });
  return {
    maxSpeakers: budget.foldCeiling,
    gated: budget.gated,
    floor: budget.remoteFloor,
    overCap: budget.overCapPromotion,
    undercountCue: budget.undercountCue,
    oneToOne: budget.oneToOne,
    autoLabel: budget.autoLabel,
  };
}

/**
 * Speaker count to show while running automatically: the user plus the remote
 * speakers found so far, never below 2 or above the supported maximum.
 *
 * @param {number} confirmedCount
 * @returns {number}
 */
function autoDisplayCount(confirmedCount) {
  return Math.min(MAX_SPEAKER_COUNT, Math.max(2, confirmedCount + 1));
}

module.exports = { resolveLiveSpeakerLimit, autoDisplayCount };
