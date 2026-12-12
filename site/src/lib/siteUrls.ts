/** Trailing-slash URL helpers for project Pages (`/Samma/`) and custom domains (`/`). */

export function siteBase(): string {
  return import.meta.env.BASE_URL.replace(/\/?$/, "/");
}

/** Internal page href with trailing slash. Pass `""` or `"/"` for home. */
export function pageHref(path = ""): string {
  const base = siteBase();
  const clean = path.replace(/^\//, "").replace(/\/?$/, "");
  if (!clean) return base;
  return `${base}${clean}/`;
}

/** Absolute canonical URL with trailing slash (except file-like paths). */
export function canonicalUrl(pathname: string, site: string | URL): URL {
  const origin = typeof site === "string" ? site : site.href;
  let path = pathname || "/";
  if (!path.endsWith("/") && !/\.[a-z0-9]+$/i.test(path)) {
    path = `${path}/`;
  }
  // Collapse `/Samma` → `/Samma/` when Astro omits the slash on the index route.
  return new URL(path, origin.endsWith("/") ? origin : `${origin}/`);
}

export function absoluteAssetUrl(assetPath: string, site: string | URL): URL {
  const base = siteBase();
  const clean = assetPath.replace(/^\//, "");
  return new URL(`${base}${clean}`.replace(/\/{2,}/g, "/").replace(":/", "://"), site);
}
