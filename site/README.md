# Sammā website

Static marketing site + docs for [Sammā](https://github.com/jakebutler/Samma), built with [Astro](https://astro.build) and Tailwind CSS v4.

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

Static assets that Astro copies as-is live in [`static/`](./static/) (named that way because the repo root gitignores `public/`). Favicon, Open Graph image, and `robots.txt` are generated on build from `samma-icon.png`.

## Launch kit

Draft Product Hunt / social copy lives in [`launch/`](./launch/) and is **not** deployed.

## Deploy

Workflow: [`.github/workflows/github-pages.yml`](../.github/workflows/github-pages.yml). Builds on pushes to `main` that touch `site/`. The owner must enable GitHub Pages (Source: GitHub Actions) before the workflow can publish — do not enable from an agent session without approval.
