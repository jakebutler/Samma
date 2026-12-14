/**
 * Site-wide constants. SITE_ORIGIN / base come from Astro config;
 * use import.meta.env.BASE_URL (via pageHref) for asset and internal links.
 */

export const SITE_NAME = "Sammā";
export const SITE_NAME_ASCII = "Samma";
export const SITE_TAGLINE = "Speak once. Stay local.";
export const SITE_DESCRIPTION =
  "Free local-first voice dictation for macOS. Press a hotkey, speak, and text pastes at the cursor. Audio stays on your Mac unless you open the door. Meeting notes, a voice assistant, and OpenRouter Free mode included.";
export const GITHUB_REPO = "https://github.com/jakebutler/Samma";
export const GITHUB_ISSUES = `${GITHUB_REPO}/issues`;
export const GITHUB_RELEASES = `${GITHUB_REPO}/releases`;
export const GITHUB_SECURITY = `${GITHUB_REPO}/security/advisories/new`;
export const OPENWHISPR_REPO = "https://github.com/OpenWhispr/openwhispr";
export const PRONUNCIATION = "SAH-muh";

/** App branch the install steps check out. */
export const APP_BRANCH = "main";

/** Plausible site id — the domain the site is served from (GitHub Pages). */
export const ANALYTICS_DOMAIN = "jakebutler.github.io";

/** Publisher details for legal pages and support. */
export const PUBLISHER = {
  legalName: "Corvo Labs",
  contactPerson: "Jake Butler",
  contactEmail: "info@corvolabs.com",
  jurisdiction: "State of California, USA",
  /** Planned custom domain (DNS not required for GitHub Pages deploy today). */
  plannedDomain: "samma.corvolabs.com",
} as const;

/** Disambiguation: unrelated Kubernetes scanner at samma.io. */
export const NAME_DISAMBIGUATION =
  "Sammā (this app) is a macOS dictation product from Corvo Labs. It is not affiliated with samma.io, the Kubernetes security scanner.";

export const NAV = [
  { href: "/download", label: "Install" },
  { href: "/docs", label: "Docs" },
  { href: "/alternatives", label: "Alternatives" },
  { href: "/support", label: "Support" },
] as const;

/** Homepage FAQ — keep in sync with FAQPage JSON-LD in BaseLayout / index. */
export const HOME_FAQS = [
  {
    question: "What is Sammā?",
    answer:
      "A free, open-source dictation app for macOS. Hotkey → speak → paste at the cursor. Meetings, notes, and a voice assistant ship with it. Local by default; cloud only with keys you add.",
  },
  {
    question: "Is Sammā a free Granola and Wispr Flow replacement?",
    answer:
      "For both jobs, yes. Meeting notes like Granola (consent-aware capture, named speakers, calendar-linked notes) and hotkey dictation like Wispr Flow. Local by default, MIT-licensed, no hosted account required for core use. Cloud is optional BYOK.",
  },
  {
    question: "Can Sammā tell Mom and Dad apart on one invite email?",
    answer:
      "Yes. An invite contact is not a person. Speaker detection splits voices; you name them on the note. People present and mentions stay separate when a household shares an address. Voice samples used for matching stay on the device unless you explicitly turn sample sync on.",
  },
  {
    question: "Does Sammā send my audio to the cloud?",
    answer:
      "Not by default. Local mode keeps audio on your Mac. Cloud speech and reasoning need keys you paste. Model downloads, updates, and calendars you connect are explicit. Voice embeddings for speaker matching stay local unless library policy turns sample sync on. See the privacy policy and network allowlist.",
  },
  {
    question: "What is OpenRouter Free mode?",
    answer:
      "Cleanup, notes, chat, and the assistant on ranked free OpenRouter models with failover. Pair with local STT so dictation stays on-device. A free OpenRouter key is enough to start.",
  },
  {
    question: "Is there a notarized Mac download?",
    answer:
      "Yes. A self-signed (not notarized) .dmg installer is on GitHub Releases and the Install page links it. First run may show a Gatekeeper prompt: use Open Anyway in System Settings → Privacy & Security. That allows Sammā only; it does not turn Gatekeeper off. A notarized build ships when demand earns an Apple Developer account.",
  },
  {
    question: "Is Sammā related to samma.io?",
    answer: NAME_DISAMBIGUATION,
  },
] as const;
