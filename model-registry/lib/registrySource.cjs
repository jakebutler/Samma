// Shared by the packaged desktop loader, release pin and registry workflows.
const REPOSITORY = "jakebutler/Samma";
const PUBLISHED_BRANCH = "model-registry-published";
const GITHUB_URL = `https://github.com/${REPOSITORY}`;
const publicationUrl = (revision = PUBLISHED_BRANCH) =>
  `https://raw.githubusercontent.com/${REPOSITORY}/${revision}/v2`;
const REGISTRY_URL = `${publicationUrl()}/manifest.json`;

// Only this exact inherited commit predates Samma publication. Never use its
// manifest, keys or catalog. Leave versions 8–17 vacant after its v7 history.
const INHERITED_TIP = "c5b1b529d91c195055d55917fb3cc3d3de8df5c0";
const FIRST_VERSION = 18;

module.exports = { GITHUB_URL, PUBLISHED_BRANCH, publicationUrl, REGISTRY_URL, INHERITED_TIP, FIRST_VERSION };
