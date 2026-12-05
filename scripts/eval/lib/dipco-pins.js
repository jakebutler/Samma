// Exact DiPCo (Dinner Party Corpus) pins — verified 2026-12-05 (far-field round).
//
// DiPCo, CDLA-Permissive 1.0:
//   Official distribution: Zenodo record 8122551 (https://zenodo.org/records/8122551),
//   a single 13.4 GB DipCo.tgz with no per-file URLs. Acquisition uses the public
//   Hugging Face mirror `huckiyang/DiPCo`, an unmodified per-file copy of the
//   Zenodo release (LICENSE.txt retained in the repo root). SHA-256 pins below
//   guard against any upstream drift; re-runs with matching local files skip
//   all network traffic.
//
// Subset choice: the three smallest eval sessions that have an U01 array
// device, taking ONLY the far-field 7-mic array channel 1 (U01.CH1) — a
// single far-field microphone, matching Gransper's system-audio tap regime.
// Close-talk headset channels (P*) are NOT used. DiPCo reference transcripts
// are known to be imperfect (word-level gold derived from the released
// session JSONs); WERs on this suite are indicative, not authoritative.

/**
 * @typedef {{ meeting: string, audioSha256: string, transcriptSha256: string }} DipcoSessionPin
 */

/** @type {DipcoSessionPin[]} */
const DIPCO_SESSIONS = [
  {
    meeting: "S01",
    audioSha256: "c8684d10e216ed328ab0bb1f12f75af694f69b64aa49a069fd56b0c624c8d81f",
    transcriptSha256: "8de69551abbce18d7729d0bdfc83c167775627e1dc099074b0dc76495a5e120e",
  },
  {
    meeting: "S07",
    audioSha256: "57c90c94da96cbb4799892ac424cad57216e014c3c4b9dc3c992f87c3bbf73aa",
    transcriptSha256: "7b9faea3b75c64da85e68eb28b8200a007bf8e93b011626e7143ca7afd36a4b1",
  },
  {
    meeting: "S08",
    audioSha256: "4fe5be05178306035d735e694550ba670dc0eb2eae995f888038609a0d1b08b9",
    transcriptSha256: "4e3b1e48b9a28b117089ceb86364b43f32714265827dc6ffc95af2137e38643a",
  },
];

const dipcoAudioUrl = (session) =>
  `https://huggingface.co/datasets/huckiyang/DiPCo/resolve/main/audio/eval/${session}_U01.CH1.wav`;

const dipcoTranscriptUrl = (session) =>
  `https://huggingface.co/datasets/huckiyang/DiPCo/resolve/main/transcriptions/eval/${session}.json`;

module.exports = { DIPCO_SESSIONS, dipcoAudioUrl, dipcoTranscriptUrl };
