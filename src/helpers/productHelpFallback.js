import topics from "../config/productHelpTopics.json" with { type: "json" };

/**
 * Single public-site origin. Custom domain later: change this one string
 * (or set SAMMA_SITE_ORIGIN for a main-process override via siteOrigin.ts consumers
 * that read env — the packaged fallback stays this default).
 */
export const SITE_ORIGIN = "https://jakebutler.github.io/Samma";

/** Docs root. Article paths in productHelpTopics.json append to this. */
export const DOCS_ORIGIN = `${SITE_ORIGIN}/docs`;

export function bundledHelp(topic, reason) {
  const article = topics[topic];
  return {
    source: "bundled",
    reason,
    retrievedAt: null,
    articles: [
      { title: topic, url: DOCS_ORIGIN + article.path, path: article.path, text: article.text },
    ],
  };
}
