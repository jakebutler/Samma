const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { version } = require("../../package.json");
const script = require.resolve("../../scripts/stage-macos-update.cjs");

function releaseFiles(t, arch) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "samma-release-stage-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const dist = path.join(cwd, "dist");
  fs.mkdirSync(dist);
  const feed = path.join(cwd, "app-update.yml");
  fs.writeFileSync(feed, "provider: github\nowner: jakebutler\nrepo: Samma\n");
  const files = ["zip", "dmg"].map((ext) => {
    const url = `Samma-${version}-${arch}.${ext}`;
    const body = Buffer.from(`archive for ${url}`);
    fs.writeFileSync(path.join(dist, url), body);
    fs.writeFileSync(path.join(dist, url + ".blockmap"), "blockmap");
    return { url, sha512: createHash("sha512").update(body).digest("base64"), size: body.length };
  });
  fs.writeFileSync(
    path.join(dist, "latest-mac.yml"),
    JSON.stringify({ version, files, path: files[0].url, sha512: files[0].sha512 })
  );
  return {
    dist,
    feed,
    files,
    run: (target) => spawnSync(process.execPath, [script, target, feed], { cwd, encoding: "utf8" }),
  };
}

for (const arch of ["arm64", "x64"]) {
  test(`stages only the matching ${arch} update, installer and blockmaps`, (t) => {
    const { dist, files, run } = releaseFiles(t, arch);
    const result = run(arch);
    assert.equal(result.status, 0, result.stderr);
    const output = path.join(dist, "release-assets");
    const names = files.flatMap(({ url }) => [url, url + ".blockmap"]);
    const manifest = `latest-${arch}-mac.yml`;
    assert.deepEqual(fs.readdirSync(output).sort(), [...names, manifest].sort());
    assert.deepEqual(
      fs.readFileSync(path.join(output, manifest)),
      fs.readFileSync(path.join(dist, "latest-mac.yml"))
    );
  });
}

test("rejects the wrong feed, cross-architecture metadata and a corrupted update", (t) => {
  const { dist, files, feed, run } = releaseFiles(t, "arm64");
  assert.notEqual(run("x64").status, 0);
  const goodFeed = fs.readFileSync(feed);
  fs.writeFileSync(feed, "provider: github\nowner: Samma\nrepo: samma\n");
  assert.notEqual(run("arm64").status, 0);
  fs.writeFileSync(feed, goodFeed);
  fs.writeFileSync(path.join(dist, files[0].url), Buffer.alloc(files[0].size));
  const result = run("arm64");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Digest mismatch/);
  assert.equal(fs.existsSync(path.join(dist, "release-assets")), false);
});
