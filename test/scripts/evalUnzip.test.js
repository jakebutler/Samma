const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const { openZip, extractZip } = require("../../scripts/eval/lib/unzip");

/** Build a minimal in-memory zip with one stored and one deflate entry. */
function makeTestZip() {
  const name1 = "hello.txt";
  const data1 = Buffer.from("hello world", "utf8");
  const name2 = "dir/nested.txt";
  const data2 = Buffer.from("nested & deflated content".repeat(10), "utf8");
  const compressed2 = zlib.deflateRawSync(data2);

  const localHeader = (name, data, method, compressedSize) => {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version
    header.writeUInt16LE(0, 6); // flags
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(0, 12); // crc (not validated by our reader)
    header.writeUInt32LE(compressedSize, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    return Buffer.concat([header, Buffer.from(name, "utf8"), data]);
  };

  const entry1 = localHeader(name1, data1, 0, data1.length);
  const entry2 = localHeader(name2, compressed2, 8, compressed2.length);

  const centralHeader = (name, localOffset, method, compressedSize, size) => {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(compressedSize, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(localOffset, 42);
    return Buffer.concat([header, Buffer.from(name, "utf8")]);
  };

  const centralBuf = Buffer.concat([
    centralHeader(name1, 0, 0, data1.length, data1.length),
    centralHeader(name2, entry1.length, 8, compressed2.length, data2.length),
  ]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(2, 10); // entry count
  eocd.writeUInt32LE(entry1.length + entry2.length, 16); // absolute offset of the central directory

  return Buffer.concat([entry1, entry2, centralBuf, eocd]);
}

test("openZip reads stored and deflate entries", () => {
  const zip = makeTestZip();
  const { entries, data } = openZip(zip);
  assert.equal(entries.length, 2);
  assert.equal(data(0).toString("utf8"), "hello world");
  assert.equal(data(1).toString("utf8"), "nested & deflated content".repeat(10));
});

test("extractZip writes the entry tree to disk", (t) => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "unzip-"));
  t.after(() => fs.rmSync(dest, { recursive: true, force: true }));
  const zipPath = path.join(dest, "test.zip");
  fs.writeFileSync(zipPath, makeTestZip());

  const outDir = path.join(dest, "out");
  extractZip(zipPath, outDir);
  assert.equal(fs.readFileSync(path.join(outDir, "hello.txt"), "utf8"), "hello world");
  assert.equal(fs.readFileSync(path.join(outDir, "dir/nested.txt"), "utf8"), "nested & deflated content".repeat(10));
});

test("openZip rejects non-zip input", () => {
  assert.throws(() => openZip(Buffer.from("definitely not a zip file")), /not a zip/);
});
