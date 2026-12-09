const MarkdownIt = require("markdown-it");
const { alignScreenshotsToSegments } = require("./tutorialAlignment");
const { collapseClickBursts } = require("./clickBursts");
const { buildTutorialMaterial } = require("./tutorialPrompt");
const { NOTHING_TO_SUMMARIZE } = require("./builtinActions");
const { fail } = require("./tutorialDraftStorage");

const markdownParser = new MarkdownIt({ html: true });
const normalized = (text) => text.trim().replace(/\s+/gu, " ");

function tutorialShots(manifest) {
  // The stopped manifest has already been validated and sorted by capture time/sequence.
  return collapseClickBursts(
    manifest.events.map((e) => ({
      ...e,
      t: e.tMs,
      ref: `tutorial-${manifest.id}-assets/${e.file}`,
    }))
  );
}

// Treat spoken material as plain text even when the speaker dictated Markdown or HTML.
function literal(text) {
  return text
    .replace(/([\\`*_\[\]<>~|&])/gu, "\\$1")
    .replace(/^([#+-])(?=\s|[#-]|$)/u, "\\$1")
    .replace(/^(\d{1,9})([.)])(?=\s)/u, "$1\\$2");
}

function basicMarkdown(text, segments, shots) {
  const { steps, unattached } = alignScreenshotsToSegments(segments, shots);
  const fullText = normalized(text);
  const material = [];
  let cursor = 0;
  const addText = (value, screenshots = []) => {
    if (value.trim()) material.push({ segment: { text: literal(value.trim()) }, screenshots });
  };
  for (const step of steps) {
    const words = normalized(step.segment.text);
    const index = fullText.indexOf(words, cursor);
    // Inconsistent timing text cannot safely locate a frame in the flat narration.
    if (index === -1) {
      return buildTutorialMaterial({
        steps: [{ segment: { text: literal(fullText) }, screenshots: [] }],
        unattached: shots,
      });
    }
    addText(fullText.slice(cursor, index));
    addText(words, step.screenshots);
    cursor = index + words.length;
  }
  addText(fullText.slice(cursor));
  return buildTutorialMaterial({ steps: material, unattached });
}

// Require the same simple portable image syntax the prompt supplies. Compare to
// the Markdown parser as well: a fenced, escaped or reference-style image can
// look like an inline reference in source while rendering something different.
function rewrittenImages(markdown, shots) {
  if (typeof markdown !== "string" || !markdown.trim()) fail("writing_failed", "write");
  const refs = [];
  const remainder = markdown.replace(/!\[([^\[\]\n]*)\]\(([^()\s]+)\)/gu, (_, alt, ref) => {
    refs.push(ref);
    return "";
  });
  if (/!\s*\[|\bshot-\d+\.png\b|\btutorial-[\da-f-]+-assets\//iu.test(remainder))
    fail("writing_failed", "write");

  const rendered = [];
  let hasProse = false;
  let heading = false;
  for (const block of markdownParser.parse(markdown, {})) {
    if (block.type === "heading_open") heading = true;
    if (block.type === "heading_close") heading = false;
    if (block.type === "html_block") fail("writing_failed", "write");
    for (const token of block.children ?? []) {
      if (token.type === "html_inline") fail("writing_failed", "write");
      if (token.type === "image") rendered.push(token.attrGet("src"));
      if (
        token.type === "link_open" &&
        /\.(?:png|jpe?g|gif|svg|webp)(?:[?#]|$)/iu.test(token.attrGet("href"))
      )
        fail("writing_failed", "write");
      if (!heading && token.type === "text") {
        const prose = token.content.replace("(screenshot may be blocked or blank)", "").trim();
        if (prose.toUpperCase() !== NOTHING_TO_SUMMARIZE && /[\p{L}\p{N}]/u.test(prose))
          hasProse = true;
      }
    }
  }
  if (!hasProse || refs.length !== rendered.length || refs.some((r, i) => r !== rendered[i]))
    fail("writing_failed", "write");

  let next = 0;
  const images = [];
  for (const shot of shots) {
    if (shot.ref === refs[next]) {
      images.push(shot.file);
      next++;
    }
  }
  if (next !== refs.length || (shots.length && !images.length)) fail("writing_failed", "write");
  return images;
}

module.exports = { tutorialShots, basicMarkdown, rewrittenImages };
