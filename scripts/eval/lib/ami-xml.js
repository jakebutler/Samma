// Parsers for the AMI Meeting Corpus manual annotations (Nite XML format).
//
// Sources (see docs/eval-harness.md for pins and licensing):
// - words/<meeting>.<SPK>.words.xml — word tokens with per-word times
// - segments/<meeting>.<SPK>.segments.xml — speaker turns (transcriber window)

const ENTITY_MAP = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&#39;": "'",
  "&#34;": '"',
};

/** @param {string} text */
function decodeXmlEntities(text) {
  return String(text).replace(/&(?:amp|lt|gt|quot|apos|#39|#34);/g, (m) => ENTITY_MAP[m] ?? m);
}

/**
 * @typedef {{ word: string, start: number, end: number }} AmiWord
 */

/**
 * Parse one AMI words XML file into timed word tokens.
 * Non-word elements (vocalsound, disfmarker, gap, comment, threshold, noinput,
 * freeze) carry no transcribable word, so they are skipped.
 *
 * @param {string} xml raw file contents
 * @returns {AmiWord[]}
 */
function parseAmiWordsXml(xml) {
  /** @type {AmiWord[]} */
  const words = [];
  const wordRe = /<w\s+[^>]*?starttime="([0-9.]+)"\s+endtime="([0-9.]+)"[^>]*>([\s\S]*?)<\/w>/g;
  for (const match of xml.matchAll(wordRe)) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    const text = decodeXmlEntities(match[3]).trim();
    if (!Number.isFinite(start) || !Number.isFinite(end) || !text) continue;
    words.push({ word: text, start, end });
  }
  return words;
}

/**
 * @typedef {{ start: number, end: number, childHref: string | null }} AmiSegment
 */

/**
 * Parse one AMI segments XML file into turn windows. Child hrefs are kept so
 * callers can correlate segments with word ids if needed; times come from the
 * transcriber_start/transcriber_end attributes.
 *
 * @param {string} xml raw file contents
 * @returns {AmiSegment[]}
 */
function parseAmiSegmentsXml(xml) {
  /** @type {AmiSegment[]} */
  const segments = [];
  const segmentRe = /<segment\s+[^>]*?transcriber_start="([0-9.]+)"\s+transcriber_end="([0-9.]+)"[^>]*>([\s\S]*?)<\/segment>/g;
  for (const match of xml.matchAll(segmentRe)) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const href = match[3].match(/href="([^"]+)"/);
    segments.push({ start, end, childHref: href ? href[1] : null });
  }
  segments.sort((a, b) => a.start - b.start);
  return segments;
}

/**
 * List the speaker channel letters present for a meeting in an extracted
 * annotations directory (e.g. A, B, C, D).
 *
 * @param {string} annotationsDir path to the extracted ami_public_manual_X dir
 * @param {string} meeting e.g. "ES2004a"
 * @returns {string[]}
 */
function amiSpeakersForMeeting(annotationsDir, meeting) {
  const fs = require("node:fs");
  const wordsDir = `${annotationsDir}/words`;
  const prefix = `${meeting}.`;
  return fs
    .readdirSync(wordsDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".words.xml"))
    .map((name) => name.slice(prefix.length, -".words.xml".length))
    .sort();
}

module.exports = { decodeXmlEntities, parseAmiWordsXml, parseAmiSegmentsXml, amiSpeakersForMeeting };
