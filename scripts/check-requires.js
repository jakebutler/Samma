#!/usr/bin/env node
// Reports every relative require/import in src/ and test/ whose target module
// is missing (mapping TS-style ".js" specifiers to ".ts" sources).
const fs = require("fs");
const path = require("path");

const EXTS = ["", ".js", ".ts", ".tsx", ".mjs", ".cjs", "/index.js", "/index.ts"];

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (/\.(test\.)?(js|ts|tsx|mjs|cjs)$/.test(entry.name)) out.push(p);
  }
  return out;
}

let missing = false;
for (const dir of ["src", "test"]) {
  for (const file of walk(dir)) {
    const code = fs.readFileSync(file, "utf8");
    const specs = [];
    for (const m of code.matchAll(/require\(["'](\.[^"']+)["']\)/g)) specs.push(m[1]);
    for (const m of code.matchAll(/(?:import|export)[^"'`]*from\s+["'](\.[^"']+)["']/g)) specs.push(m[1]);
    for (const m of code.matchAll(/import\s*\(\s*["'](\.[^"']+)["']\s*\)/g)) specs.push(m[1]);
    for (const spec of new Set(specs)) {
      const base = path.resolve(path.dirname(file), spec);
      let ok = EXTS.some((ext) => fs.existsSync(base + ext));
      if (!ok && spec.endsWith(".js"))
        ok = EXTS.some((ext) => fs.existsSync(base.replace(/\.js$/, ".ts") + ext));
      if (!ok) {
        console.log(`${file} -> ${spec}`);
        missing = true;
      }
    }
  }
}
if (!missing) console.log("ALL-RESOLVE");
