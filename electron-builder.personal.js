"use strict";

const { personalElectronBuilderConfig } = require("./scripts/lib/personalMacPackaging");

// Loaded only when package:personal-mac passes --config. The public
// electron-builder.json stays the Developer ID, notarized release config.
// electron-builder does not coerce mac.notarize, so false has to be a boolean.
module.exports = function personalElectronBuilderConfigFromEnv() {
  return personalElectronBuilderConfig(
    process.env.SAMMA_PERSONAL_LEAF_SHA1,
    process.env.SAMMA_PERSONAL_UPDATE_ARCH
  );
};
