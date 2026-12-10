/**
 * Site-wide constants. SITE_ORIGIN / base come from Astro config;
 * use import.meta.env.BASE_URL for asset and internal links.
 */

export const SITE_NAME = "Sammā";
export const SITE_NAME_ASCII = "Samma";
export const SITE_TAGLINE = "Local-first voice dictation for macOS";
export const SITE_DESCRIPTION =
  "Press a hotkey, speak, and your words land at the cursor. Speech-to-text runs on your Mac — or with your own provider keys.";
export const GITHUB_REPO = "https://github.com/jakebutler/Samma";
export const GITHUB_ISSUES = `${GITHUB_REPO}/issues`;
export const GITHUB_RELEASES = `${GITHUB_REPO}/releases`;
export const GITHUB_SECURITY = `${GITHUB_REPO}/security/advisories/new`;
export const OPENWHISPR_REPO = "https://github.com/OpenWhispr/openwhispr";
export const PRONUNCIATION = "SAH-muh";

/** Owner blanks — fill before publishing legal pages as final. */
export const OWNER_BLANKS = {
  legalName: "[LEGAL_NAME]",
  contactEmail: "[CONTACT_EMAIL]",
  jurisdiction: "[JURISDICTION]",
  communityUrl: null as string | null,
} as const;

export const NAV = [
  { href: "/download", label: "Download" },
  { href: "/docs", label: "Docs" },
  { href: "/support", label: "Support" },
] as const;
