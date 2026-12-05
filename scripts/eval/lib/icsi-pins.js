// Exact ICSI Meeting Corpus pins — verified 2026-12-05 (see docs/eval-harness.md).
//
// ICSI Meeting Corpus public release 1.0, CC BY 4.0:
//   audio:       the mixed "interaction" headset stream, distributed as a
//                single wav per meeting. The official Edinburgh distribution
//                (https://groups.inf.ed.ac.uk/ami/icsi/download/) hands out
//                audio through an interactive form with no static per-file
//                URLs, so acquisition uses the public Hugging Face mirror
//                `aaronyee/icsi-meeting-corpus`, an unmodified copy of the
//                official release 1.0 (build manifest included in the repo).
//                SHA-256 pins below guard against any upstream drift.
//   annotations: ICSI core annotations v1.0 (NXT), distributed by the AMI
//                Consortium at Edinburgh as a direct static download.
//
// sha256 pins make the acquisition script fail loudly if an upstream file ever
// changes; re-runs with matching local files skip all network traffic.

const ICSI_ANNOTATIONS_URL = "https://groups.inf.ed.ac.uk/ami/ICSICorpusAnnotations/ICSI_core_NXT.zip";
const ICSI_ANNOTATIONS_SHA256 = "cf4860245b9ca9c9ed11a66e5a74cfea2a99a686a52f7580aa0a6bc2225895a9";

/**
 * @typedef {{ meeting: string, audioSha256: string }} IcsiMeetingPin
 */

/** @type {IcsiMeetingPin[]} */
const ICSI_MEETINGS = [
  {
    meeting: "Bdb001",
    audioSha256: "74ded35b52877dd300effd32ed25d8c390fe9eecfaf451c080271778751842d9",
  },
  {
    meeting: "Bmr001",
    audioSha256: "ffde13212fd08a1d89e057f7983fabee90c46f448b8ac62d412e6139776940af",
  },
  {
    meeting: "Bed002",
    audioSha256: "d68b9fc71d084a0403c88216a2a2cb9d8388c104a3b7869576849633a83c1543",
  },
];

const icsiAudioUrl = (meeting) =>
  `https://huggingface.co/datasets/aaronyee/icsi-meeting-corpus/resolve/main/Signals/${meeting}/${meeting}.interaction.wav`;

module.exports = { ICSI_ANNOTATIONS_URL, ICSI_ANNOTATIONS_SHA256, ICSI_MEETINGS, icsiAudioUrl };
