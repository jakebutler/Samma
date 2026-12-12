import sharp from "sharp";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const staticDir = path.join(root, "static");
const iconPath = path.join(staticDir, "samma-icon.png");

const SITE_ORIGIN = (process.env.SITE_ORIGIN || "https://jakebutler.github.io").replace(/\/$/, "");
const SITE_BASE = (process.env.SITE_BASE ?? "/Samma").replace(/\/?$/, "") || "";
const siteRoot = `${SITE_ORIGIN}${SITE_BASE}/`;

await mkdir(staticDir, { recursive: true });

const icon = await readFile(iconPath);

await sharp(icon).resize(32, 32).png().toFile(path.join(staticDir, "favicon-32.png"));
await sharp(icon).resize(180, 180).png().toFile(path.join(staticDir, "apple-touch-icon.png"));

const width = 1200;
const height = 630;
const svg = `
<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#121723"/>
      <stop offset="1" stop-color="#1a2438"/>
    </linearGradient>
    <linearGradient id="wave" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#2f8cf0"/>
      <stop offset="1" stop-color="#22b3ae"/>
    </linearGradient>
    <linearGradient id="gloss" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0"/>
      <stop offset="0.48" stop-color="#ffffff" stop-opacity="0.55"/>
      <stop offset="0.55" stop-color="#ffffff" stop-opacity="0.1"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <radialGradient id="aurora" cx="0.2" cy="0.1" r="0.8">
      <stop offset="0" stop-color="#3d9bff" stop-opacity="0.45"/>
      <stop offset="0.55" stop-color="#34c8c1" stop-opacity="0.18"/>
      <stop offset="1" stop-color="#34c8c1" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#bg)"/>
  <rect width="${width}" height="${height}" fill="url(#aurora)"/>
  <path d="M0 470 C 180 420, 320 520, 500 480 S 820 420, 1000 470 S 1140 520, 1200 490 L 1200 630 L 0 630 Z" fill="url(#wave)" opacity="0.92"/>
  <path d="M0 470 C 180 420, 320 520, 500 480 S 820 420, 1000 470 S 1140 520, 1200 490 L 1200 520 S 1140 540, 1000 500 S 820 450, 500 510 S 320 540, 180 490 S 0 500, 0 500 Z" fill="url(#gloss)" opacity="0.85"/>
  <path d="M0 500 C 200 460, 360 540, 540 505 S 860 450, 1040 495 S 1160 540, 1200 520" fill="none" stroke="#ffffff" stroke-opacity="0.4" stroke-width="3"/>
  <text x="96" y="250" fill="#f4f7fb" font-family="Arial, Helvetica, sans-serif" font-size="92" font-weight="700">Sammā</text>
  <text x="96" y="320" fill="#b7c0d0" font-family="Arial, Helvetica, sans-serif" font-size="36">Local-first voice dictation for macOS</text>
  <text x="96" y="380" fill="#8b95a8" font-family="Arial, Helvetica, sans-serif" font-size="26">Hotkey → local transcription → text at the cursor</text>
</svg>`;

const ogBase = await sharp(Buffer.from(svg)).png().toBuffer();
const iconOverlay = await sharp(icon).resize(160, 160).png().toBuffer();
await sharp(ogBase)
  .composite([{ input: iconOverlay, top: 190, left: 960 }])
  .png()
  .toFile(path.join(staticDir, "og.png"));

await writeFile(
  path.join(staticDir, "robots.txt"),
  `User-agent: *
Allow: /

# AI search / citation crawlers (explicit allow)
User-agent: GPTBot
Allow: /

User-agent: ChatGPT-User
Allow: /

User-agent: PerplexityBot
Allow: /

User-agent: ClaudeBot
Allow: /

User-agent: Google-Extended
Allow: /

Sitemap: ${siteRoot}sitemap-index.xml
`,
);

const llms = `# Sammā

> Local-first voice dictation, meeting transcription, and notes for macOS. MIT-licensed. Pronounced SAH-muh.

Sammā is a free, open-source desktop app. Speech stays on your Mac by default. Optional cloud paths use Bring Your Own Key providers, including OpenRouter Free mode for language-model features.

Not affiliated with samma.io (Kubernetes security scanner) or OpenWhispr (hard-fork upstream).

## Install

- Install / build from source: ${siteRoot}download/
- Notarized macOS installer: in progress (ships when demand justifies an Apple Developer account)

## Product

- Home: ${siteRoot}
- Docs: ${siteRoot}docs/
- FAQ: ${siteRoot}faq/
- OpenRouter Free mode: ${siteRoot}docs/features/openrouter-free/
- Local models: ${siteRoot}docs/guides/local-models/
- Privacy: ${siteRoot}privacy/
- Support: ${siteRoot}support/

## Alternatives (SEO comparisons)

- Free Granola and Wispr Flow replacement: ${siteRoot}alternatives/
- vs Granola (meeting notes): ${siteRoot}alternatives/granola/
- vs Wispr Flow / Superwhisper (dictation): ${siteRoot}alternatives/superwhisper/
- vs Murmur: ${siteRoot}alternatives/murmur/

## Source

- GitHub: https://github.com/jakebutler/Samma
`;

await writeFile(path.join(staticDir, "llms.txt"), llms);

console.log(`Wrote favicon-32.png, apple-touch-icon.png, og.png, robots.txt, llms.txt (origin ${siteRoot})`);
