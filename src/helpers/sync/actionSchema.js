const { BUILTIN_ACTIONS, LEGACY_DETAILED_NOTES } = require("../builtinActions");

function ensureActionColumns(db) {
  const columns = db.pragma("table_info(actions)");
  if (!columns.some((c) => c.name === "account_id"))
    db.exec("ALTER TABLE actions ADD COLUMN account_id TEXT");
  if (!columns.some((c) => c.name === "builtin_edited")) {
    db.exec("ALTER TABLE actions ADD COLUMN builtin_edited INTEGER NOT NULL DEFAULT 0");
    // Old versions did not record edit origin. Recognize today's defaults and
    // the earlier stock prompts/names that the app upgrades at launch.
    for (const row of db.prepare("SELECT * FROM actions WHERE is_builtin=1").all()) {
      const stock = [...BUILTIN_ACTIONS, LEGACY_DETAILED_NOTES].find(
        (a) => a.translationKey === row.translation_key
      );
      if (!stock) continue;
      const stockPrompt = row.sections == null && stock.previousPrompts?.includes(row.prompt);
      if (
        (!stockPrompt &&
          (row.prompt !== stock.prompt ||
            row.sections !== (stock.sections ? JSON.stringify(stock.sections) : null))) ||
        (row.name !== stock.name && !stock.previousNames?.includes(row.name)) ||
        (row.description !== stock.description &&
          !stock.previousDescriptions?.includes(row.description) &&
          !stockPrompt) ||
        // Previous releases also changed stock icons and order at launch.
        // Only the user-edit path updated updated_at.
        (row.updated_at !== row.created_at &&
          (row.icon !== stock.icon || row.sort_order !== stock.sortOrder))
      )
        db.prepare("UPDATE actions SET builtin_edited=1 WHERE id=?").run(row.id);
    }
  }
}
module.exports = { ensureActionColumns };
