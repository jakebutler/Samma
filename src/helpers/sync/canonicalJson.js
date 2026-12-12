const { createHash } = require("node:crypto");

// Sort recursively, including objects inside arrays. JSON.stringify supplies
// the protocol's number/string encoding (and undefined handling).
function canonicalJson(value) {
  function sorted(input) {
    if (input && typeof input.toJSON === "function") input = input.toJSON();
    if (Array.isArray(input)) return input.map(sorted);
    if (input && typeof input === "object") {
      const result = Object.create(null);
      for (const key of Object.keys(input).sort()) result[key] = sorted(input[key]);
      return result;
    }
    return input;
  }
  // Serializing manually is necessary: JSON.stringify reorders integer keys.
  function encode(input) {
    if (Array.isArray(input)) return `[${input.map((v) => encode(v) ?? "null").join(",")}]`;
    if (input && typeof input === "object") {
      return `{${Object.keys(input)
        .sort()
        .flatMap((key) => {
          const value = encode(input[key]);
          return value === undefined ? [] : [`${JSON.stringify(key)}:${value}`];
        })
        .join(",")}}`;
    }
    return JSON.stringify(input);
  }
  return encode(sorted(value));
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}
function hashJson(value) {
  return sha256(canonicalJson(value));
}

// PostgreSQL jsonb::text is used by the protocol for field-size checks and
// inventory/chain content hashes. It has different spacing and key ordering.
function postgresJsonText(value) {
  if (Array.isArray(value)) return `[${value.map(postgresJsonText).join(", ")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort(
        (a, b) =>
          Buffer.byteLength(a) - Buffer.byteLength(b) ||
          Buffer.compare(Buffer.from(a), Buffer.from(b))
      )
      .map((key) => `${JSON.stringify(key)}: ${postgresJsonText(value[key])}`)
      .join(", ")}}`;
  const text = JSON.stringify(value);
  if (typeof value !== "number" || !text.includes("e")) return text;
  const [mantissa, exponent] = text.split("e");
  const negative = mantissa.startsWith("-");
  const digits = mantissa.replace(/[-.]/g, "");
  const point = mantissa.replace(/^-/, "").split(".")[0].length + Number(exponent);
  const decimal =
    point <= 0
      ? `0.${"0".repeat(-point)}${digits}`
      : point >= digits.length
        ? digits + "0".repeat(point - digits.length)
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return (negative ? "-" : "") + decimal;
}
module.exports = { canonicalJson, sha256, hashJson, postgresJsonText };
