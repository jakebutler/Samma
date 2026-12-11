// Seed the persisted state an older installation can bring to a local operation.
function linkNote(db, id, cloudId, updatedAt = null, owner = null) {
  db.db
    .prepare(
      "UPDATE notes SET cloud_id = ?, cloud_updated_at = ?, owner_user_id = ?, sync_status = 'synced' WHERE id = ?"
    )
    .run(cloudId, updatedAt, owner, id);
}

function linkRow(db, table, id, cloudId) {
  db.db
    .prepare(`UPDATE ${table} SET cloud_id = ?, sync_status = 'synced' WHERE id = ?`)
    .run(cloudId, id);
}

function seedTeamSpace(db, { id, name, workspace_id: workspaceId = null }) {
  db.db
    .prepare(
      "INSERT OR IGNORE INTO spaces (kind, client_space_id, cloud_space_id, name, workspace_id, sync_status) VALUES ('team', ?, ?, ?, ?, 'synced')"
    )
    .run(id, id, name, workspaceId);
  const space = db.db.prepare("SELECT id FROM spaces WHERE cloud_space_id = ?").get(id);
  db.db
    .prepare("INSERT OR IGNORE INTO space_accounts (space_id, account_id) VALUES (?, ?)")
    .run(space.id, db.activeAccountId);
  return db.getSpace(space.id);
}

module.exports = { linkNote, linkRow, seedTeamSpace };
