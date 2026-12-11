"use strict";

const {
  personalElectronBuilderConfig,
  installPersonalFindIdentityFallback,
} = require("./scripts/lib/personalMacPackaging");

// Loaded only when package:personal-mac passes --config. The public
// electron-builder.json stays the Developer ID, notarized release config.
// electron-builder does not coerce mac.notarize, so false has to be a boolean.
module.exports = function personalElectronBuilderConfigFromEnv() {
  const leaf = process.env.SAMMA_PERSONAL_LEAF_SHA1;
  // Must run inside the electron-builder process before signing: the trusted
  // find-identity list skips the untrusted personal leaf otherwise.
  installPersonalFindIdentityFallback(leaf);
  return personalElectronBuilderConfig(leaf, process.env.SAMMA_PERSONAL_UPDATE_ARCH);
};
