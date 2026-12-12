"use strict";

const { installSelfSignedIdentityFallback } = require("./scripts/lib/personalMacPackaging");
const { readPin } = require("./scripts/lib/macReleaseSigning");

module.exports = function macReleaseConfig() {
  const config = { extends: "electron-builder.json", forceCodeSigning: true };
  if (process.env.MAC_SIGNING_MODE === "developer-id") return config;
  if (process.env.MAC_SIGNING_MODE !== "self-signed") throw new Error("Missing macOS signing mode");
  const { sha1 } = readPin();
  installSelfSignedIdentityFallback("Samma", sha1);
  // Keep public artifact names, update channel, sign hook and entitlements.
  // electron-builder needs boolean false, not the string from a CLI override.
  return { ...config, mac: { identity: sha1, notarize: false } };
};
