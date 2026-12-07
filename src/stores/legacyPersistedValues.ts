// Before the Samma rename, persisted values carried the app name that shipped
// then: mode settings stored "openwhispr" (cloud model ids "openwhispr-cloud")
// and the typed-report template ids carried the fork's previous name
// ("notes.actions.builtin.gransper*"). Rewrite those values in place once at
// startup so every reader sees one form and the next persist writes the new
// one; anything else is left untouched. The SQLite copies of the template ids
// are rewritten by the actions migration in src/helpers/database.js.

const LEGACY_PERSISTED_VALUES: Record<string, string> = {
  openwhispr: "samma",
  "openwhispr-cloud": "samma-cloud",
  "notes.actions.builtin.gransperStandup": "notes.actions.builtin.sammaStandup",
  "notes.actions.builtin.gransperTechReview": "notes.actions.builtin.sammaTechReview",
  "notes.actions.builtin.gransperSalesReport": "notes.actions.builtin.sammaSalesReport",
  "notes.actions.builtin.gransperDiscoveryReport":
    "notes.actions.builtin.sammaDiscoveryReport",
};

const MIGRATED_FLAG = "legacyPersistedValuesMigrated";

export type MinimalStorage = Pick<
  Storage,
  "length" | "key" | "getItem" | "setItem"
>;

export function rewriteLegacyPersistedValues(storage: MinimalStorage): number {
  let rewritten = 0;
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key === null) continue;
    const value = storage.getItem(key);
    if (value === null) continue;
    const replacement = LEGACY_PERSISTED_VALUES[value];
    if (replacement === undefined || replacement === value) continue;
    storage.setItem(key, replacement);
    rewritten += 1;
  }
  return rewritten;
}

export function migrateLegacyPersistedValues(storage: MinimalStorage): number {
  if (storage.getItem(MIGRATED_FLAG) === "true") return 0;
  const rewritten = rewriteLegacyPersistedValues(storage);
  storage.setItem(MIGRATED_FLAG, "true");
  return rewritten;
}
