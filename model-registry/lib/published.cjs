const { verifyEnvelope, MAX_ENVELOPE_BYTES } = require("./envelope.cjs");
const { readPreviousManifest } = require("./publication.cjs");
const trusted = require("../trusted-keys.json");

const { execFileSync } = require("node:child_process");
const { GITHUB_URL, PUBLISHED_BRANCH, publicationUrl, INHERITED_TIP } = require("./registrySource.cjs");

function publishedTip() {
  const line = execFileSync("git", ["ls-remote", `${GITHUB_URL}.git`, `refs/heads/${PUBLISHED_BRANCH}`], {
    encoding: "utf8",
    timeout: 30000,
  });
  const commit = line.split(/\s/)[0];
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error(`No ${PUBLISHED_BRANCH} branch on ${GITHUB_URL}`);
  return commit;
}

async function readBounded(response) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > MAX_ENVELOPE_BYTES) throw new Error("Publication too large");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// The inherited branch is not a Samma baseline. Once its tip moves, a missing
// or untrusted manifest must fail CI, even on a 404.
async function fetchPublished(fetch = globalThis.fetch, tip = publishedTip) {
  const commit = tip();
  if (commit === INHERITED_TIP) return null;
  const response = await fetch(`${publicationUrl(commit)}/manifest.json`, {
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`Publication manifest HTTP ${response.status}`);
  return readPreviousManifest(verifyEnvelope(await readBounded(response), trusted));
}

module.exports = { fetchPublished, publishedTip };
