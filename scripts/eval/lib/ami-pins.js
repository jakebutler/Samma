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
  // Expanded round-2 set (verified 2026-12-05). IS1001a/ES2004a above stay
  // first and untouched — issue #3's published round-1 scores depend on them.
  {
    meeting: "ES2002a",
    audioSha256: "9c76866990fcc8b84006dc32d273ad99df439090b748ebe72103bb78c3216ee7",
  },
  {
    meeting: "ES2003a",
    audioSha256: "41cf861afafc20e70061c6cc82b2cb1c620d630be6d13361da928f04fc00beea",
  },
  {
    meeting: "ES2005a",
    audioSha256: "ac33e7b18ae72931e65dc279af4b129370ad62ca6ed64299b9e35f356e3f8ed8",
  },
  {
    meeting: "ES2006a",
    audioSha256: "1b1a0b273f2f589abc8788b6f9a2ba5ae343c2aa71fc425f48c8b79ce1406eef",
  },
  {
    meeting: "IS1002b",
    audioSha256: "2714833e12db9318fdf2f5165e192a0ee3d4a596e858aac7f85c33c7bf5fac9b",
  },
  {
    meeting: "IS1003b",
    audioSha256: "996b3781d63e85c42f84d49edb8b6c8224db4e985a346dfecf741d0ec5d83ae5",
  },
  {
    meeting: "IS1004b",
    audioSha256: "a477f5a67c2c82eadc007a015596d0a47df2a8cc465d3880126b89deb13aaedf",
  },
  {
    meeting: "IS1005a",
    audioSha256: "cfb67dda357aa1281f610a98ff99d2247c409a9f0bc5fcef2622175ec5c57e6c",
  },
  {
    meeting: "TS3005a",
    audioSha256: "431faf4e85eeeb4653256bc8e4f36aaf06dc71538a58b1b6c1a78f2df81276ea",
  },
  {
    meeting: "TS3006a",
    audioSha256: "d3a14878e387563dd7f6cc4d9fa26e70cd1073f2b7f90102a076878cb29bb6f3",
  },
];

const amiAudioUrl = (meeting) =>
  `https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/${meeting}/audio/${meeting}.Mix-Headset.wav`;

module.exports = { AMI_ANNOTATIONS_VERSION, AMI_ANNOTATIONS_URL, AMI_ANNOTATIONS_SHA256, AMI_MEETINGS, amiAudioUrl };
