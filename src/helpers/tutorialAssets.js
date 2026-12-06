// Tutorial output placement (build spec Pillar 2: `tutorials/<title>.md` plus
// `tutorials/<title>-assets/` holding the screenshots, referenced with
// relative paths so the folder is portable). Pure and dependency-free, so the
// renderer (which names the assets in generation prompts) and the main
// process (which writes and cleans them) agree on the layout, and the tests
// pin it.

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
