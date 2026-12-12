const { projectOrigin } = require("../transport/httpTransport");

function validRegion(region) {
  return (
    typeof region === "string" &&
    (["americas", "apac", "emea"].includes(region) || /^[a-z]{2}-[a-z]+-[1-9]$/.test(region))
  );
}

function validate(data) {
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("invalid_pairing_link");
  const { url, publishable_key, code, library_name } = data;
  projectOrigin(url);
  if (
    typeof publishable_key !== "string" ||
    !/^sb_publishable_[\w-]{1,256}$/.test(publishable_key) ||
    typeof code !== "string" ||
    !/^[a-f0-9]{32}$/.test(code) ||
    typeof library_name !== "string" ||
    !library_name.trim() ||
    library_name.length > 200
  )
    throw new Error("invalid_pairing_link");
  return {
    url,
    publishable_key,
    code,
    library_name,
    ...(data.mode === "cloud" && { mode: "cloud" }),
    ...(Number.isSafeInteger(data.notes) && data.notes >= 0 && { notes: data.notes }),
    ...(validRegion(data.region) && { region: data.region }),
  };
}

function encodePairing(protocol, data) {
  return (
    protocol + "://pair#v1." + Buffer.from(JSON.stringify(validate(data))).toString("base64url")
  );
}

function parsePairing(protocol, link) {
  const prefix = protocol + "://pair#v1.";
  if (typeof link !== "string" || link.length > 4096 || !link.trim().startsWith(prefix))
    throw new Error("invalid_pairing_link");
  const encoded = link.trim().slice(prefix.length);
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) throw new Error("invalid_pairing_link");
  try {
    return validate(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new Error("invalid_pairing_link");
  }
}

module.exports = { encodePairing, parsePairing };
