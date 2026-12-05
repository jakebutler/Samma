// Parsers for the ICSI Meeting Corpus core annotations (NXT format).
//
// The ICSI release uses the same NITE conventions as AMI's annotations but is
// a separate distribution with its own layout and attribute spelling:
//   Words/<meeting>.<CH>.words.xml    — word tokens (same shape as AMI's)
//   Segments/<meeting>.<CH>.segs.xml  — speaker turns using plain
//                                       starttime/endtime attributes (AMI
//                                       uses transcriber_start/transcriber_end)
//
// Words parse with the shared AMI word parser; only segments and speaker
// discovery differ, so they live here.

const fs = require("node:fs");

/**
 * Parse one ICSI segments XML file into turn windows.
 *
 * @param {string} xml raw file contents
 * @returns {Array<{ start: number, end: number, participant: string | null }>}
 */
function parseIcsiSegmentsXml(xml) {
  /** @type {Array<{ start: number, end: number, participant: string | null }>} */
  const segments = [];
  const segmentRe = /<segment\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/segment>)/g;
  for (const match of xml.matchAll(segmentRe)) {
    const attrs = match[1];
    const startMatch = attrs.match(/starttime="([0-9.]+)"/);
    const endMatch = attrs.match(/endtime="([0-9.]+)"/);
    if (!startMatch || !endMatch) continue;
    const start = Number(startMatch[1]);
    const end = Number(endMatch[1]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const participant = attrs.match(/participant="([^"]+)"/);
    segments.push({ start, end, participant: participant ? participant[1] : null });
  }
  segments.sort((a, b) => a.start - b.start);
  return segments;
}

/**
 * List the headset channel letters present for a meeting in an extracted ICSI
 * annotations directory (e.g. A, B, C), discovered from the Words/ folder.
 *
 * @param {string} annotationsRoot path to the extracted ICSI annotation root
 *   (the directory containing Words/, Segments/, ...)
 * @param {string} meeting e.g. "Bdb001"
 * @returns {string[]}
 */
function icsiSpeakersForMeeting(annotationsRoot, meeting) {
  const wordsDir = `${annotationsRoot}/Words`;
  const prefix = `${meeting}.`;
  return fs
    .readdirSync(wordsDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".words.xml"))
    .map((name) => name.slice(prefix.length, -".words.xml".length))
    .filter((letter) => letter.length > 0)
    .sort();
}

module.exports = { parseIcsiSegmentsXml, icsiSpeakersForMeeting };
