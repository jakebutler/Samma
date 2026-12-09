"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Packaged into personal builds as process.resourcesPath/PERSONAL-UNNOTARIZED.
// electron-updater then requests personal-unnotarized-<arch>-mac.yml instead of
// the public latest-<arch>-mac.yml feed that Developer ID releases publish.
const PERSONAL_UPDATE_MARKER = "PERSONAL-UNNOTARIZED";

function normalizeMacArch(arch) {
  return arch === "arm64" ? "arm64" : "x64";
}

function personalMacUpdateChannel(arch) {
  return `personal-unnotarized-${normalizeMacArch(arch)}`;
}

function publicMacUpdateChannel(arch) {
  return normalizeMacArch(arch) === "arm64" ? "latest-arm64" : "latest-x64";
}

function isPersonalMacBuild(resourcesPath, existsSync = fs.existsSync) {
  if (!resourcesPath) return false;
  try {
    return existsSync(path.join(resourcesPath, PERSONAL_UPDATE_MARKER));
  } catch {
    return false;
  }
}

function resolveMacUpdateChannel({
  nativeArch,
  resourcesPath,
  existsSync = fs.existsSync,
} = {}) {
  const arch = normalizeMacArch(nativeArch);
  if (isPersonalMacBuild(resourcesPath, existsSync)) {
    return personalMacUpdateChannel(arch);
  }
  return publicMacUpdateChannel(arch);
}

module.exports = {
  PERSONAL_UPDATE_MARKER,
  isPersonalMacBuild,
  normalizeMacArch,
  personalMacUpdateChannel,
  publicMacUpdateChannel,
  resolveMacUpdateChannel,
};
