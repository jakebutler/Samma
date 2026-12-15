import { defineConfig } from "astro/config";
import mdx from "@astrojs/mdx";
import sitemap from "@astrojs/sitemap";
import tailwindcss from "@tailwindcss/vite";

/**
 * One config value for the site origin and base path.
 * Production: https://samma.corvolabs.com/ (custom domain, base "/").
 * The Pages workflow sets these explicitly; local dev uses the same values.
 */
const SITE_ORIGIN = process.env.SITE_ORIGIN || "https://samma.corvolabs.com";
const SITE_BASE = process.env.SITE_BASE ?? "/";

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
