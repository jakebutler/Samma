// Minimal zip extraction using node:zlib (no external dependency).
// Supports the standard deflate/stored entries produced by Info-ZIP (which is
// what the AMI annotations package ships as). Encrypted and deflate64 entries
// are rejected loudly rather than silently mis-extracted.

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

/**
 * @typedef {{ name: string, isDirectory: boolean }} ZipEntry
 */

/**
 * @param {Buffer} buffer zip file bytes
 * @returns {{ entries: ZipEntry[], data: (entryIndex: number) => Buffer }}
 */
function openZip(buffer) {
  // End of central directory record: signature 0x06054b50.
  const eocdSig = 0x06054b50;
  let eocd = -1;
  // Search from the end (comment can precede EOCD).
  for (let i = buffer.length - 22; i >= 0 && i > buffer.length - 22 - 65557; i -= 1) {
    if (buffer.readUInt32LE(i) === eocdSig) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip archive (no end-of-central-directory record)");

  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);

  /** @type {{ name: string, isDirectory: boolean, method: number, compressedSize: number, localOffset: number }[]} */
  const central = [];
  let ptr = centralOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error("corrupt zip central directory");
    }
    const method = buffer.readUInt16LE(ptr + 10);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localOffset = buffer.readUInt32LE(ptr + 42);
    const name = buffer.slice(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    const flags = buffer.readUInt16LE(ptr + 8);
    if (flags & 0x1) throw new Error(`zip entry "${name}" is encrypted — unsupported`);
    central.push({ name, isDirectory: name.endsWith("/"), method, compressedSize, localOffset });
    ptr += 46 + nameLen + extraLen + commentLen;
  }

  const data = (entryIndex) => {
    const entry = central[entryIndex];
    if (entry.isDirectory) return Buffer.alloc(0);
    const lo = entry.localOffset;
    if (buffer.readUInt32LE(lo) !== 0x04034b50) {
      throw new Error(`corrupt zip local header for "${entry.name}"`);
    }
    const nameLen = buffer.readUInt16LE(lo + 26);
    const extraLen = buffer.readUInt16LE(lo + 28);
    const dataStart = lo + 30 + nameLen + extraLen;
    const raw = buffer.slice(dataStart, dataStart + entry.compressedSize);
    if (entry.method === 0) return raw;
    if (entry.method === 8) return zlib.inflateRawSync(raw);
    throw new Error(`zip entry "${entry.name}" uses unsupported compression method ${entry.method} (deflate64?)`);
  };

  return { entries: central, data };
}

/**
 * Extract a zip archive to a destination directory, creating it if needed.
 *
 * @param {string} zipPath
 * @param {string} destDir
 */
function extractZip(zipPath, destDir) {
  const { entries, data } = openZip(fs.readFileSync(zipPath));
  fs.mkdirSync(destDir, { recursive: true });
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const target = path.join(destDir, entry.name);
    if (entry.isDirectory) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data(i));
  }
  return entries.map((e) => e.name);
}

module.exports = { openZip, extractZip };
