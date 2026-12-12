const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { bundledRegistryData: modelRegistry } = require("../../src/models/registryData.js");

const SRC = path.join(__dirname, "../../src");
const LOCALES = path.join(SRC, "locales");
const NAMESPACES = ["translation", "prompts"];
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
const T_CALL = /\bt\(\s*(['"`])([A-Za-z0-9_.-]+)\1/g;
// messageKey values are passed to t() as a variable, so the T_CALL scan
// cannot see them and a typo would render as the raw key string.
const MESSAGE_KEY = /\bmessageKey\s*[:=]\s*(['"`])([A-Za-z0-9_.-]+)\1/g;
const INTERPOLATION = /\{\{\s*([\w.]+)/g;

const load = (lang, namespace) =>
  JSON.parse(fs.readFileSync(path.join(LOCALES, lang, `${namespace}.json`), "utf8"));

function flatten(value, prefix = "", out = new Map()) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, prefix ? `${prefix}.${key}` : key, out);
    }
  } else {
    out.set(prefix, value);
  }
  return out;
}

function sourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "locales" && entry.name !== "dist") sourceFiles(full, out);
    } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const stripPlural = (key) => key.replace(PLURAL_SUFFIX, "");

function registryDescriptionKeys(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) registryDescriptionKeys(child, out);
  } else if (node && typeof node === "object") {
    // Retired models never reach a picker (registryData strips them), so their
    // descriptions never render.
    if (node.retired) return out;
    if (typeof node.descriptionKey === "string") out.push(node.descriptionKey);
    for (const child of Object.values(node)) registryDescriptionKeys(child, out);
  }
  return out;
}

test("every t() key referenced in source resolves in en", () => {
  const keys = new Set();
  for (const namespace of NAMESPACES) {
    for (const key of flatten(load("en", namespace)).keys()) keys.add(key);
  }
  // i18next also resolves a plural base and a parent path returned as an object.
  const bases = new Set([...keys].map(stripPlural));
  const parents = new Set();
  for (const key of keys) {
    const parts = key.split(".");
    for (let i = 1; i < parts.length; i += 1) parents.add(parts.slice(0, i).join("."));
  }

  const broken = [];
  for (const file of sourceFiles(SRC)) {
    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(T_CALL)) {
      const key = match[2];
      if (!key.includes(".")) continue;
      if (keys.has(key) || bases.has(key) || parents.has(key)) continue;
      broken.push(
        `${path.relative(SRC, file)}:${source.slice(0, match.index).split("\n").length} → ${key}`
      );
    }
  }

  assert.deepEqual(broken, [], `Missing en translations:\n${broken.join("\n")}`);
});

// Model descriptions are data-driven (t(descriptionKey, { defaultValue })), so
// the source scan above can't see them and a missing key silently falls back
// to English.
test("every model registry descriptionKey resolves in en", () => {
  const en = flatten(load("en", "translation"));
  const keys = registryDescriptionKeys(modelRegistry);
  assert.ok(keys.length > 0, "no descriptionKey found in the model registry");

  const broken = keys.filter((key) => typeof en.get(key) !== "string" || en.get(key) === "");
  assert.deepEqual(broken, [], `Registry descriptionKeys missing in en:\n${broken.join("\n")}`);
});

// Compares names, not repeat counts — wording can reference the same
// variable a different number of times.
const variables = (value) =>
  typeof value === "string"
    ? [...new Set([...value.matchAll(INTERPOLATION)].map((m) => m[1]))].sort()
    : [];

// A plural form may use any variable from any of en's forms of the same message, since a
// language's `one` can cover more than 1; it may also leave one out. Every other key
// matches en exactly.
function interpolationMismatches(en, translated) {
  const pluralVariables = new Map();
  for (const [key, value] of en) {
    if (!PLURAL_SUFFIX.test(key)) continue;
    const base = stripPlural(key);
    const names = pluralVariables.get(base) ?? new Set();
    for (const name of variables(value)) names.add(name);
    pluralVariables.set(base, names);
  }

  const mismatches = [];
  for (const [key, value] of translated) {
    const allowed = PLURAL_SUFFIX.test(key) ? pluralVariables.get(stripPlural(key)) : undefined;
    if (allowed) {
      const unknown = variables(value).filter((name) => !allowed.has(name));
      if (unknown.length > 0) mismatches.push(`${key} uses {{${unknown.join("}}, {{")}}}`);
    } else if (en.has(key) && variables(value).join() !== variables(en.get(key)).join()) {
      mismatches.push(`${key} has different {{variables}} than en`);
    }
  }
  return mismatches;
}

test("a plural form may use a variable from another of en's forms, but not a new one", () => {
  const en = new Map([
    ["invite.submit_one", "Send invite"],
    ["invite.submit_other", "Send {{count}} invites"],
    ["invite.title", "Invite {{name}}"],
  ]);

  assert.deepEqual(
    interpolationMismatches(
      en,
      new Map([
        ["invite.submit_one", "Send one {{count}} invite"],
        ["invite.submit_two", "Send a pair"],
        ["invite.title", "Invite {{name}}"],
      ])
    ),
    []
  );
  assert.deepEqual(
    interpolationMismatches(
      en,
      new Map([
        ["invite.submit_one", "Send {{total}} invite"],
        ["invite.title", "Invite"],
      ])
    ),
    ["invite.submit_one uses {{total}}", "invite.title has different {{variables}} than en"]
  );
});

test("every messageKey literal resolves in en", () => {
  const keys = new Set();
  for (const namespace of NAMESPACES) {
    for (const key of flatten(load("en", namespace)).keys()) keys.add(key);
  }

  const missing = [];
  for (const file of sourceFiles(SRC)) {
    const source = fs.readFileSync(file, "utf8");
    for (const [, , key] of source.matchAll(MESSAGE_KEY)) {
      if (!keys.has(stripPlural(key))) missing.push(`${key} (${path.relative(SRC, file)})`);
    }
  }

  assert.deepEqual(missing, [], `unresolved messageKey values:\n${missing.join("\n")}`);
});

test("sync copy has matching keys and interpolation variables in all eleven translations", () => {
  const copy = (lang) => {
    return flatten(load(lang, "translation").sync);
  };
  const en = copy("en");
  for (const lang of ["ar", "de", "es", "fr", "it", "ja", "pt", "ru", "zh-CN", "zh-TW"]) {
    const translated = copy(lang);
    assert.deepEqual([...translated.keys()].sort(), [...en.keys()].sort(), lang);
    assert.deepEqual(interpolationMismatches(en, translated), [], lang);
    assert.ok([...translated.values()].every(value => typeof value === "string" && value.trim()), lang);
  }
});
