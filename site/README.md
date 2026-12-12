# Sammā website

Static marketing site + docs for [Sammā](https://github.com/jakebutler/Samma), built with [Astro](https://astro.build) and Tailwind CSS v4.

Design tokens: [`design.md`](./design.md). Visual system follows matte ink + liquid glass (icon materials) and Modern Web Guidance patterns (scroll-driven reveals, Popover nav, `oklab` mixing, reduced-motion opt-in).

## Preview locally

```bash
export PATH="$HOME/.nvm/versions/node/v24.22.0/bin:$PATH"
cd site
npm_config_cache=/tmp/samma-site-npm-cache npm install
node ./scripts/generate-social-assets.mjs
npm_config_cache=/tmp/samma-site-npm-cache npm run build
npm run preview
```

Dev server (base path still `/Samma/`):

```bash
npm run dev
```

Open `http://localhost:4321/Samma/`.

## Configuration

- `SITE_ORIGIN` — default `https://jakebutler.github.io`
- `SITE_BASE` — default `/Samma` (set to `/` for a custom domain at the apex)

Static assets that Astro copies as-is live in [`static/`](./static/) (named that way because the repo root gitignores `public/`). Favicon, Open Graph image, `robots.txt`, and `llms.txt` are generated on build from `samma-icon.png`.

### Custom domain (`samma.corvolabs.com`)

When DNS is ready:

1. Create a CNAME record: `samma.corvolabs.com` → `jakebutler.github.io`
2. In the Pages workflow, set:
   - `SITE_ORIGIN=https://samma.corvolabs.com`
   - `SITE_BASE=/`
3. Add `site/static/CNAME` containing `samma.corvolabs.com` (or write it in the build step) so GitHub Pages binds the domain
4. Enable HTTPS in the repo Pages settings after the first successful deploy

Do **not** flip `SITE_BASE` until DNS answers — the live project Pages URL (`/Samma/`) would break.

## Launch kit

Draft Product Hunt / social copy lives in [`launch/`](./launch/) and is **not** deployed.

## Deploy

Workflow: [`.github/workflows/github-pages.yml`](../.github/workflows/github-pages.yml). Builds on pushes to `main` that touch `site/`. The owner must enable GitHub Pages (Source: GitHub Actions) before the workflow can publish — do not enable from an agent session without approval.

## Indexing (no Search Console yet)

Until Search Console / Bing Webmaster are connected:

1. Keep `robots.txt` + `sitemap-index.xml` published (build already does)
2. Request indexing via Google’s URL Inspection once a property exists
3. Share the site from GitHub / social so crawlers discover it
