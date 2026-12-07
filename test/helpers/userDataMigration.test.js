const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  pickLegacyUserDataDir,
  migrateLegacyUserData,
} = require("../../src/helpers/userDataMigration.js");

test("pickLegacyUserDataDir is channel-exact", () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), "samma-userdata-"));
  try {
    // A dev build must not adopt the production legacy dir, only its own.
    fs.mkdirSync(path.join(appData, "Gransper"), { recursive: true });
    assert.equal(pickLegacyUserDataDir(appData, "development"), null);
    assert.equal(pickLegacyUserDataDir(appData, "production"), path.join(appData, "Gransper"));

    fs.mkdirSync(path.join(appData, "Gransper-development"), { recursive: true });
    assert.equal(
      pickLegacyUserDataDir(appData, "development"),
      path.join(appData, "Gransper-development")
    );

    // OpenWhispr-channel dirs (the upstream app's layout) are candidates too.
    fs.mkdirSync(path.join(appData, "OpenWhispr-staging"), { recursive: true });
    assert.equal(
      pickLegacyUserDataDir(appData, "staging"),
      path.join(appData, "OpenWhispr-staging")
    );

    assert.equal(pickLegacyUserDataDir(appData, "unknown-channel"), null);
  } finally {
    fs.rmSync(appData, { recursive: true, force: true });
  }
});

test("migrateLegacyUserData copies the legacy dir and keeps it as backup", () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), "samma-userdata-"));
  try {
    const legacy = path.join(appData, "Gransper-development");
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "settings-store.json"), "{}");

    const target = path.join(appData, "Samma-development");
    const from = migrateLegacyUserData({ appData, targetDir: target, channel: "development" });

    assert.equal(from, legacy);
    assert.equal(
      fs.readFileSync(path.join(target, "settings-store.json"), "utf8"),
      "{}",
      "the copy carries the data"
    );
    assert.equal(
      fs.existsSync(path.join(legacy, "settings-store.json")),
      true,
      "the legacy dir stays as backup"
    );
  } finally {
    fs.rmSync(appData, { recursive: true, force: true });
  }
});

test("migrateLegacyUserData is a no-op when the target already exists or no legacy dir does", () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), "samma-userdata-"));
  try {
    const target = path.join(appData, "Samma-development");
    assert.equal(migrateLegacyUserData({ appData, targetDir: target, channel: "development" }), null);
    assert.equal(fs.existsSync(target), false, "nothing is created without a legacy dir");

    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(path.join(appData, "Gransper-development"), { recursive: true });
    assert.equal(
      migrateLegacyUserData({ appData, targetDir: target, channel: "development" }),
      null,
      "an existing profile is never overwritten"
    );
    assert.equal(fs.readdirSync(target).length, 0);
  } finally {
    fs.rmSync(appData, { recursive: true, force: true });
  }
});

test("migrateLegacyUserData cleans up a failed copy instead of leaving it half-done", () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), "samma-userdata-"));
  try {
    const legacy = path.join(appData, "Gransper-development");
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "settings-store.json"), "{}");

    const target = path.join(appData, "Samma-development");
    const warnings = [];
    const originalCpSync = fs.cpSync;
    fs.cpSync = () => {
      throw new Error("simulated copy failure");
    };
    let from;
    try {
      from = migrateLegacyUserData({
        appData,
        targetDir: target,
        channel: "development",
        log: { warn: (...parts) => warnings.push(parts.join(" ")) },
      });
    } finally {
      fs.cpSync = originalCpSync;
    }
    assert.equal(from, null, "the failure is reported, not thrown into startup");
    assert.equal(warnings.length > 0, true, "the failure is logged, not swallowed");
    assert.equal(fs.existsSync(target), false, "a partial copy is removed");
    assert.equal(
      fs.existsSync(path.join(legacy, "settings-store.json")),
      true,
      "the legacy backup is untouched"
    );
  } finally {
    fs.rmSync(appData, { recursive: true, force: true });
  }
});
