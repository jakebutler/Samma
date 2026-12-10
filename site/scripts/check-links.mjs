import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const base = (process.env.SITE_BASE ?? "/Samma").replace(/\/?$/, "");

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else if (entry.name.endsWith(".html")) files.push(full);
  }
  return files;
}

function fileToUrlPath(file) {
  let rel = path.relative(dist, file).split(path.sep).join("/");
  if (rel.endsWith("/index.html")) rel = rel.slice(0, -"/index.html".length) + "/";
  else if (rel === "index.html") rel = "/";
  else if (rel.endsWith(".html")) rel = rel.slice(0, -".html".length);
  if (!rel.startsWith("/")) rel = "/" + rel;
  return `${base}${rel === "/" ? "/" : rel}`;
}

function resolveHref(pageUrlPath, href) {
  if (!href || href.startsWith("http") || href.startsWith("mailto:") || href.startsWith("data:")) {
    return null;
  }
  if (href.startsWith("#")) return null;
  const bare = href.split("#")[0].split("?")[0];
  if (!bare) return null;
  if (bare.startsWith(base + "/") || bare === base || bare === base + "/") return bare;
  if (bare.startsWith("/") && !bare.startsWith(base)) {
    // Root-absolute without base — invalid for project pages
    return bare;
  }
  // Relative to current page URL
  const pageDir = pageUrlPath.endsWith("/") ? pageUrlPath : pageUrlPath.replace(/\/[^/]*$/, "/");
  try {
    const resolved = new URL(bare, `https://example.com${pageDir}`);
    return resolved.pathname;
  } catch {
    return null;
  }
}

function existsInDist(urlPath) {
  let clean = urlPath.split("#")[0].split("?")[0];
  if (clean === base) clean = base + "/";
  if (!clean.startsWith(base + "/") && clean !== base + "/") return null;
  let rel = clean.slice(base.length) || "/";
  if (rel.endsWith("/")) rel += "index.html";
  else if (!path.extname(rel)) rel += "/index.html";
  return path.join(dist, rel.replace(/^\//, ""));
}

const htmlFiles = await walk(dist);
const missing = [];
const checked = new Set();

for (const file of htmlFiles) {
  const pageUrl = fileToUrlPath(file);
  const html = await readFile(file, "utf8");
  // Ignore client script bodies — minified templates like href="${c}" are not real links.
  const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  const hrefs = [...markup.matchAll(/\b(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
  for (const href of hrefs) {
    if (href.includes("${")) continue;
    const resolved = resolveHref(pageUrl, href);
    if (!resolved) continue;
    const key = `${pageUrl}::${resolved}`;
    if (checked.has(key)) continue;
    checked.add(key);

    if (resolved.startsWith("/") && !resolved.startsWith(base)) {
      missing.push({ from: path.relative(dist, file), href, reason: "missing base path" });
      continue;
    }

    const target = existsInDist(resolved);
    if (!target) continue;
    try {
      await stat(target);
    } catch {
      missing.push({ from: path.relative(dist, file), href, reason: `missing file for ${resolved}` });
    }
  }
}

if (missing.length) {
  console.error(`Broken internal links (${missing.length}):`);
  for (const row of missing) console.error(`  ${row.from} → ${row.href} (${row.reason})`);
  process.exit(1);
}

console.log(`OK: checked ${checked.size} internal refs across ${htmlFiles.length} pages (base ${base || "/"}).`);
