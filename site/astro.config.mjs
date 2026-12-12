import { defineConfig } from "astro/config";
import mdx from "@astrojs/mdx";
import sitemap from "@astrojs/sitemap";
import tailwindcss from "@tailwindcss/vite";

/**
 * One config value for the site origin and base path.
 * GitHub project pages today: https://jakebutler.github.io/Samma/
 * Custom domain later (e.g. samma.corvolabs.com): SITE_ORIGIN=https://samma.corvolabs.com SITE_BASE=/
 */
const SITE_ORIGIN = process.env.SITE_ORIGIN || "https://jakebutler.github.io";
const SITE_BASE = process.env.SITE_BASE ?? "/Samma";

export default defineConfig({
  site: SITE_ORIGIN,
  base: SITE_BASE,
  trailingSlash: "always",
  // Named `static` because the repo root gitignores any `public/` folder.
  publicDir: "static",
  integrations: [
    mdx(),
    sitemap({
      serialize(item) {
        item.lastmod = new Date();
        return item;
      },
    }),
  ],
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
