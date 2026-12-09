const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { copyFile, mkdir, readFile, stat } = require("node:fs/promises");
const path = require("node:path");
const { load } = require("js-yaml");

async function stage(arch, feedPath) {
  assert.ok(["arm64", "x64"].includes(arch), "Invalid update architecture");
  const { version } = require("../package.json");
  const feed = load(await readFile(feedPath, "utf8"));
  assert.equal(feed.provider, "github");
  assert.equal(`${feed.owner}/${feed.repo}`, "jakebutler/Samma");
  const descriptor = "dist/latest-mac.yml";
  const metadata = load(await readFile(descriptor, "utf8"));
  assert.equal(metadata.version, version);
  const base = `Samma-${version}-${arch}`;
  const names = [`${base}.dmg`, `${base}.zip`];
  assert.deepEqual(metadata.files.map((file) => file.url).sort(), names);
  assert.equal(metadata.path, `${base}.zip`);
  assert.equal(metadata.sha512, metadata.files.find((f) => f.url === metadata.path).sha512);
  const assets = [];
  for (const { url, size, sha512 } of metadata.files) {
    const file = path.join("dist", url);
    assert.equal((await stat(file)).size, size, `Size mismatch: ${url}`);
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    assert.equal(hash.digest("base64"), sha512, `Digest mismatch: ${url}`);
    assert.ok((await stat(file + ".blockmap")).size > 0, `Empty blockmap: ${url}`);
    assets.push(file, file + ".blockmap");
  }
  const output = "dist/release-assets";
  await mkdir(output);
  for (const file of assets) await copyFile(file, path.join(output, path.basename(file)));
  await copyFile(descriptor, path.join(output, `latest-${arch}-mac.yml`));
}

stage(...process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
