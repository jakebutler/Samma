const { app } = require("electron");
const os = require("os");
const fs = require("fs");
const path = require("path");

// Same rule as safeTempDir: native whisper/parakeet binaries crash on Windows
// when model paths contain spaces or non-ASCII (CJK / Cyrillic profile dirs).
function pathHasProblematicChars(candidate) {
  return !/^[\x21-\x7E]*$/.test(candidate);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getAsciiSafeFallbackRoot() {
  const candidates = [
    path.join(process.env.ProgramData || "C:\\ProgramData", "Samma", "cache"),
    path.join(process.env.SystemDrive || "C:", "Samma", "cache"),
  ];

  for (const candidate of candidates) {
    if (pathHasProblematicChars(candidate)) continue;
    try {
      return ensureDir(candidate);
    } catch {}
  }

  return null;
}

function getPreferredCacheRoot(homeCache) {
  if (process.env.SAMMA_CACHE_ROOT) {
    return process.env.SAMMA_CACHE_ROOT;
  }

  if (process.platform === "win32") {
    const redirectedProfile = process.env.USERPROFILE;
    if (redirectedProfile && path.isAbsolute(redirectedProfile)) {
      return path.join(redirectedProfile, ".cache", "samma");
    }
  }

  if (process.platform === "linux") {
    const xdgCacheHome = process.env.XDG_CACHE_HOME;
    if (xdgCacheHome && path.isAbsolute(xdgCacheHome)) {
      return path.join(xdgCacheHome, "samma");
    }
  }

  return homeCache;
}

// Only these subdirs move from the home cache to getCacheRoot(). yt-dlp is
// read from the home cache directly by its manager (and tolerates non-ASCII
// paths), so it must stay put.
const RELOCATED_SUBDIRS = ["whisper-models", "parakeet-models", "diarization-models", "models"];

let migratedRootPair = null;

function rollbackMigration(completedMoves) {
  for (const move of completedMoves.reverse()) {
    try {
      if (!fs.existsSync(move.to)) continue;

      if (move.copied) {
        fs.cpSync(move.to, move.from, { recursive: true });
        fs.rmSync(move.to, { recursive: true, force: true });
      } else if (!fs.existsSync(move.from)) {
        fs.renameSync(move.to, move.from);
      }
    } catch {}
  }
}

function migrateLegacyModelDirs(legacyRoot, targetRoot) {
  const rootPair = `${legacyRoot}\0${targetRoot}`;
  if (migratedRootPair === rootPair) return true;

  const completedMoves = [];
  let staging = null;
  try {
    ensureDir(targetRoot);

    for (const subdir of RELOCATED_SUBDIRS) {
      const from = path.join(legacyRoot, subdir);
      const to = path.join(targetRoot, subdir);
      if (!fs.existsSync(from) || fs.existsSync(to)) continue;

      try {
        fs.renameSync(from, to);
        completedMoves.push({ from, to, copied: false });
      } catch {
        // Cross-volume move: copy to a staging dir first so an interrupted
        // copy can never be mistaken for a complete model dir.
        staging = `${to}.migrating`;
        fs.rmSync(staging, { recursive: true, force: true });
        fs.cpSync(from, staging, { recursive: true });
        fs.renameSync(staging, to);
        staging = null;
        completedMoves.push({ from, to, copied: true });
      }
    }

    for (const move of completedMoves) {
      if (move.copied) fs.rmSync(move.from, { recursive: true, force: true });
    }

    migratedRootPair = rootPair;
    return true;
  } catch {
    if (staging) {
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch {}
    }
    rollbackMigration(completedMoves);
    return false;
  }
}

// Cache roots earlier releases downloaded models into, checked read-only by
// the getModelsDirForService fallback: the pre-rename home cache, and the
// Windows ProgramData root the upstream app used.
function getLegacyCacheRoots(homeDir) {
  return [
    path.join(homeDir, ".cache", "openwhispr"),
    path.join(process.env.ProgramData || "C:\\ProgramData", "OpenWhispr", "cache"),
  ];
}

function getCacheRoot() {
  const homeDir = app?.getPath?.("home") || os.homedir();
  const homeCache = path.join(homeDir, ".cache", "samma");
  let targetRoot = getPreferredCacheRoot(homeCache);

  if (process.platform === "win32" && pathHasProblematicChars(targetRoot)) {
    targetRoot = getAsciiSafeFallbackRoot() || homeCache;
  }

  if (targetRoot === homeCache) return homeCache;
  return migrateLegacyModelDirs(homeCache, targetRoot) ? targetRoot : homeCache;
}

function getModelsDirForService(service) {
  const dir = path.join(getCacheRoot(), `${service}-models`);
  // Fallback read: a model downloaded before the rename still lives under a
  // legacy cache root. Models are re-downloadable, so the legacy dir only
  // needs to stay readable, not moved.
  if (!fs.existsSync(dir)) {
    const homeDir = app?.getPath?.("home") || os.homedir();
    for (const legacyRoot of getLegacyCacheRoots(homeDir)) {
      const legacyDir = path.join(legacyRoot, `${service}-models`);
      if (fs.existsSync(legacyDir)) return legacyDir;
    }
  }
  return dir;
}

// Only missing paths mean the model was removed. Permission and I/O failures
// must reach callers that can retry checking storage.
function isModelFileReadable(filePath) {
  try {
    // A Windows ACL can permit reading attributes while denying file data.
    // Nonblocking open also avoids waiting on a pipe at a model-file path.
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      return fs.fstatSync(fd).isFile();
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

module.exports = {
  getCacheRoot,
  getModelsDirForService,
  isModelFileReadable,
  pathHasProblematicChars,
};
