// Shared by the editor and every SQLite connection that executes its triggers.
// SQLite's built-in lower() folds ASCII only.
function foldKey(value) {
  return typeof value === "string" ? value.toLowerCase() : value;
}
module.exports = { foldKey };
