// Exact AMI dataset pins — verified 2026-12-05 (see docs/eval-harness.md).
//
// AMI Meeting Corpus, CC BY 4.0:
//   audio:       official AMI mirror, per-meeting headset mix, 16 kHz mono 16-bit PCM WAV
//   annotations: ami_public_manual_1.6.2.zip (v1.6.2 manual words + segments)
//
// sha256 pins make the acquisition script fail loudly if an upstream file ever
// changes; re-runs with matching local files skip all network traffic.

const AMI_ANNOTATIONS_VERSION = "1.6.2";

const AMI_ANNOTATIONS_URL = `https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_${AMI_ANNOTATIONS_VERSION}.zip`;
const AMI_ANNOTATIONS_SHA256 = "b56e5babb2496b8795deeeda7e71178d7fbc9963f94276cf2a3f4b56ebbc9f9d";

/**
 * @typedef {{ meeting: string, audioSha256: string }} AmiMeetingPin
 */

/** @type {AmiMeetingPin[]} */
const AMI_MEETINGS = [
  {
    meeting: "IS1001a",
    audioSha256: "3630cc7415931e4dc91e3cd022cd7b6123057a055e8ac4114bdf010398ed89f0",
  },
  {
    meeting: "ES2004a",
    audioSha256: "3e2560b19bee6952c7c7ce041b0f1ea8a7ea9468044c4eea79d2a2c67e24ab0f",
  },
];

const amiAudioUrl = (meeting) =>
  `https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/${meeting}/audio/${meeting}.Mix-Headset.wav`;

module.exports = { AMI_ANNOTATIONS_VERSION, AMI_ANNOTATIONS_URL, AMI_ANNOTATIONS_SHA256, AMI_MEETINGS, amiAudioUrl };
