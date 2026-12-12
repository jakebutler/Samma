const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createPackage } = require("@electron/asar");
const { verifyFFmpeg } = require("../../scripts/afterPack");
const { installFFmpeg, pinnedAsset } = require("../../scripts/download-ffmpeg");

const target = "darwin-arm64";
const manifest = {
  tag: "ffmpeg-lgpl-vtest",
  sha256: { "ffmpeg-darwin-arm64": createHash("sha256").update("verified").digest("hex") },
};
const asset = pinnedAsset(target, manifest);

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-pack-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resources = path.join(dir, "Resources");
  const file = path.join(resources, "bin", "ffmpeg");
  return { dir, resources, file };
}

test("download requires an exact target pin even with a warm cache", async (t) => {
  assert.throws(() => pinnedAsset("darwin-x64", manifest), /Missing FFmpeg SHA-256 pin/);
  assert.throws(() => pinnedAsset(target, { sha256: {} }), /Missing FFmpeg SHA-256 pin/);
  assert.equal(
    asset.url,
    "https://github.com/jakebutler/Samma/releases/download/ffmpeg-lgpl-vtest/ffmpeg-darwin-arm64"
  );
  const { file } = fixture(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "stale");
  await assert.rejects(
    installFFmpeg(file, asset, (_, dest) => fs.writeFileSync(dest, "bad")),
    /SHA-256 mismatch/
  );
  assert.equal(fs.readFileSync(file, "utf8"), "stale");
  await installFFmpeg(file, asset, (_, dest) => fs.writeFileSync(dest, "verified"));
  await installFFmpeg(file, asset, () => assert.fail("cache hit should not download"));
  fs.accessSync(file, fs.constants.X_OK);
});

for (const inside of [true, false]) {
  test(`afterPack rejects ffmpeg-static ${inside ? "inside" : "outside"} ASAR`, async (t) => {
    const { dir, resources, file } = fixture(t);
    const check = () => verifyFFmpeg(resources, target, manifest);
    assert.throws(check, /missing or unverified/);
    await installFFmpeg(file, asset, (_, dest) => fs.writeFileSync(dest, "verified"));
    const source = path.join(dir, "app");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "main.js"), "");
    const modules = inside ? source : path.join(resources, "app.asar.unpacked");
    const legacy = path.join(modules, "node_modules", "nested", "node_modules", "ffmpeg-static");
    if (!inside) {
      await createPackage(source, path.join(resources, "app.asar"));
      check();
      fs.writeFileSync(file, "modified");
      assert.throws(check, /missing or unverified/);
      fs.writeFileSync(file, "verified");
    }
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "ffmpeg"), "legacy");
    if (inside) await createPackage(source, path.join(resources, "app.asar"));
    assert.throws(check, /ffmpeg-static must never ship/);
  });
}
