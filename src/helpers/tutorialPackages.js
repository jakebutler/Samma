const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const {
  packageAssetsDir: assetsDir,
  packageAssetRef: refFor,
  imageRefs,
} = require("./tutorialAssets");
const { isId, kind, fail, directory, syncDir } = require("./tutorialDraftStorage");

const receiptName = ".samma-export.json";
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const shotName = /^shot-[0-9]{4,}\.png$/;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const badPackage = () => fail("export_failed", "export");

function parseRef(ref) {
  if (typeof ref !== "string") return null;
  const match = /^tutorial-([a-f0-9-]+)-assets\/(shot-[0-9]{4,}\.png)$/.exec(ref);
  return match && isId(match[1]) ? { id: match[1], file: match[2] } : null;
}

function readFile(file) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) badPackage();
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function writeFile(file, bytes) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function exists(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}
function sameList(a, b) {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

// Unlink only inventory-owned bytes. A Finder-opened snapshot can contain
// additional files or edits. Missing entries are normal after a partial cleanup.
function removeMatchingFile(file, digest) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.nlink === 1 && sha256(readFile(file)) === digest) fs.unlinkSync(file);
}

function removeEmpty(dir) {
  try {
    fs.rmdirSync(dir);
  } catch (error) {
    if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(error.code)) throw error;
  }
}

class TutorialPackages {
  constructor(root) {
    this.root = path.resolve(root);
  }
  location(id, prefix = "") {
    if (!isId(id)) badPackage();
    return path.join(directory(this.root), prefix + id);
  }
  receipt(id, dir = this.location(id)) {
    directory(dir);
    const r = JSON.parse(readFile(path.join(dir, receiptName)));
    const digest = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
    if (
      r.version !== 1 ||
      r.draftId !== id ||
      !digest(r.markdownSha256) ||
      !kind(r.resultKind) ||
      !Array.isArray(r.images) ||
      !r.images.every(
        (i) => typeof i?.file === "string" && shotName.test(i.file) && digest(i.sha256)
      ) ||
      new Set(r.images.map((i) => i.file)).size !== r.images.length
    )
      badPackage();
    return r;
  }
  image(id, file, inventory, dir = this.location(id)) {
    const entry = inventory.images.find((i) => i.file === file);
    if (!entry) badPackage();
    const bytes = readFile(path.join(directory(path.join(dir, assetsDir(id))), entry.file));
    if (
      !bytes.subarray(0, pngSignature.length).equals(pngSignature) ||
      sha256(bytes) !== entry.sha256
    )
      badPackage();
    return { ref: refFor(id, file), bytes, sha256: entry.sha256 };
  }
  verify(id, output, dir = this.location(id)) {
    const inventory = this.receipt(id, dir);
    const body = readFile(path.join(dir, "Tutorial.md"));
    const files = inventory.images.map((i) => i.file);
    if (
      sha256(body) !== inventory.markdownSha256 ||
      !sameList(
        imageRefs(body.toString("utf8")),
        files.map((f) => refFor(id, f))
      ) ||
      (output &&
        (sha256(output.markdown) !== inventory.markdownSha256 ||
          output.resultKind !== inventory.resultKind ||
          !sameList(output.images, files)))
    )
      badPackage();
    for (const file of files) this.image(id, file, inventory, dir);
    return inventory;
  }
  async stage(ctx) {
    const {
      manifest: { id },
      output,
      assertCurrent,
      inputPath,
    } = ctx;
    assertCurrent();
    if (!exists(this.root)) {
      fs.mkdirSync(this.root, { mode: 0o700 });
      syncDir(path.dirname(this.root));
    }
    const target = this.location(id);
    if (exists(target)) {
      const inventory = this.verify(id, output);
      for (const entry of inventory.images) {
        try {
          if (sha256(readFile(inputPath(entry.file))) !== entry.sha256) badPackage();
        } catch (error) {
          // After a completed rename the verified snapshot can be the only
          // surviving copy. A conflicting original must still be reported.
          if (error.code !== "ENOENT") throw error;
        }
      }
      syncDir(this.root);
      return inventory;
    }
    const temp = this.location(id, ".staging-");
    // Only one main process owns the profile and only one operation owns this
    // UUID. A crash can leave its private, unpublished sibling half written.
    fs.rmSync(temp, { recursive: true, force: true });
    fs.mkdirSync(temp, { mode: 0o700 });
    const images = [];
    const assetDir = path.join(temp, assetsDir(id));
    try {
      writeFile(path.join(temp, "Tutorial.md"), output.markdown);
      if (output.images.length) fs.mkdirSync(assetDir, { mode: 0o700 });
      for (const file of output.images) {
        // Admit scope changes and erasure between screenshots. The eraser
        // drains this operation before touching its staging directory.
        await new Promise((resolve) => setImmediate(resolve));
        await ctx.waitForOwner();
        assertCurrent();
        if (!shotName.test(file)) badPackage();
        const bytes = readFile(inputPath(file));
        if (!bytes.length) badPackage();
        writeFile(path.join(assetDir, file), bytes);
        images.push({ file, sha256: sha256(bytes) });
      }
      if (images.length) syncDir(assetDir);
      writeFile(
        path.join(temp, receiptName),
        JSON.stringify({
          version: 1,
          draftId: id,
          resultKind: output.resultKind,
          markdownSha256: sha256(output.markdown),
          images,
        })
      );
      syncDir(temp);
      const inventory = this.verify(id, output, temp);
      assertCurrent();
      if (exists(target)) badPackage();
      fs.renameSync(temp, target);
      syncDir(this.root);
      return inventory;
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  remove(id, { erase = false } = {}) {
    if (!exists(this.root)) return;
    const target = this.location(id);
    if (exists(target)) {
      directory(target);
      if (erase) {
        fs.rmSync(target, { recursive: true });
      } else {
        const receipt = path.join(target, receiptName);
        if (exists(receipt)) {
          const inventory = this.receipt(id);
          const assets = path.join(target, assetsDir(id));
          if (fs.lstatSync(assets, { throwIfNoEntry: false })?.isDirectory()) {
            for (const { file, sha256 } of inventory.images)
              removeMatchingFile(path.join(assets, file), sha256);
            syncDir(assets);
            removeEmpty(assets);
          }
          removeMatchingFile(path.join(target, "Tutorial.md"), inventory.markdownSha256);
          // Leave the receipt until all original files have been accounted for.
          syncDir(target);
          fs.unlinkSync(receipt);
          syncDir(target);
        }
        removeEmpty(target);
      }
    }
    fs.rmSync(this.location(id, ".staging-"), { recursive: true, force: true });
    syncDir(this.root);
  }
}
module.exports = { TutorialPackages, parseRef, imageRefs, exists };
