const fs = require("fs");
const path = require("path");

// Earlier releases stored userData under the app name that shipped then: the
// pre-rename fork ("Gransper[-channel]") and the upstream app
// ("OpenWhispr[-channel]"). Production has no channel suffix.
const LEGACY_DIR_NAMES_BY_CHANNEL = {
  development: ["Gransper-development", "OpenWhispr-development"],
  staging: ["Gransper-staging", "OpenWhispr-staging"],
  production: ["Gransper", "OpenWhispr"],
};

// Pure so the selection rules stay testable: the first legacy dir that exists
// wins, or null when there is nothing to migrate.
function pickLegacyUserDataDir(appData, channel, exists = (p) => fs.existsSync(p)) {
  for (const name of LEGACY_DIR_NAMES_BY_CHANNEL[channel] ?? []) {
    const candidate = path.join(appData, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

// Copy the legacy userData dir into the new location, keeping the old dir as
// backup — never move-destructively, so an interrupted copy costs nothing the
// user cannot fall back to. Best-effort: a failure logs and the app starts
// with a fresh profile rather than blocking startup. Returns the dir copied
// from, or null when nothing was migrated.
function migrateLegacyUserData({ appData, targetDir, channel, log = console }) {
  if (fs.existsSync(targetDir)) return null;
  const from = pickLegacyUserDataDir(appData, channel);
  if (!from) return null;
  try {
    fs.cpSync(from, targetDir, { recursive: true, errorOnExist: true, force: false });
    return from;
  } catch (error) {
    log.warn?.(
      `[Startup] Legacy profile migration from ${from} failed; starting with a fresh profile`,
      { error: error?.message }
    );
    // A partial copy must not masquerade as migrated data.
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
    } catch {}
    return null;
  }
}

module.exports = { pickLegacyUserDataDir, migrateLegacyUserData };
