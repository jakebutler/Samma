const { randomUUID, createHash } = require("node:crypto");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function uuidv4() {
  return randomUUID();
}
function uuidv5(libraryId, key) {
  if (!UUID.test(libraryId)) throw new Error("Invalid library UUID");
  const bytes = createHash("sha1")
    .update(Buffer.from(libraryId.replace(/-/g, ""), "hex"))
    .update(String(key), "utf8")
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x50;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
module.exports = { uuidv4, uuidv5, isUuid: (id) => typeof id === "string" && UUID.test(id) };
