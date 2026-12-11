import { defineConfig } from "astro/config";
import mdx from "@astrojs/mdx";
import sitemap from "@astrojs/sitemap";
import tailwindcss from "@tailwindcss/vite";

/**
 * One config value for the site origin and base path.
 * GitHub project pages: https://jakebutler.github.io/Samma/
 * Custom domain later: set SITE_ORIGIN + SITE_BASE=/ (or leave BASE empty).
 */
const SITE_ORIGIN = process.env.SITE_ORIGIN || "https://jakebutler.github.io";
const SITE_BASE = process.env.SITE_BASE ?? "/Samma";

export default defineConfig({
  site: SITE_ORIGIN,
  base: SITE_BASE,
  // Named `static` because the repo root gitignores any `public/` folder.
  publicDir: "static",
  integrations: [mdx(), sitemap()],
  vite: {
    plugins: [tailwindcss()],
  },
  markdown: {
    shikiConfig: {
      themes: {
        light: "github-light",
        dark: "github-dark",
      },
      defaultColor: false,
    },
  },
});
