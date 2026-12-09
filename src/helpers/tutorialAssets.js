import MarkdownIt from "markdown-it";

const markdown = new MarkdownIt();

// New packages keep their name through title edits, moves and sync-ID changes.
export const packageAssetsDir = (id) => `tutorial-${id}-assets`;
export const packageAssetRef = (id, file) => `${packageAssetsDir(id)}/${file}`;

export function imageRefs(content) {
  const refs = [];
  function visit(token) {
    if (token.type === "image") refs.push(token.attrGet("src"));
    else token.children?.forEach(visit);
  }
  markdown.parse(content, {}).forEach(visit);
  return refs;
}

// Legacy title-based paths continue to resolve as they did before packages.
export const TUTORIALS_ROOT = "tutorials";
const ASSETS_SUFFIX = "-assets";

// The assets directory takes the note file's name plus the suffix, so a
// renamed note keeps its images beside it the way the mirror renames the .md.
export function assetsDirName(title) {
  return `${fileBaseName(title)}${ASSETS_SUFFIX}`;
}

// Relative reference written into the Markdown — POSIX separators on every
// platform, so the folder moves between machines and renders on GitHub.
export function relativeAssetRef(title, fileName) {
  return `${assetsDirName(title)}/${fileName}`;
}

// Mirrors the mirror's own id-slug conventions closely enough for a directory
// name: the mirror's file naming keeps the note id, which a folder shown to
// the user need not.
function fileBaseName(title) {
  const base = String(title ?? "")
    .normalize("NFC")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  return base.length > 0 ? base : "tutorial";
}
