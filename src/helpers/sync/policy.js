const { legacyOwned, nextLife } = require("./accountEntities");
const { addMembership, markDirty } = require("./journal");

const historyEnabled = (binding) => JSON.parse(binding.policy).dictation_history !== false;

// A forgotten person's sample tombstone still has to reach the server after
// syncVoiceSamples is turned off. Ordinary sample creates stay on the device.
function forgottenSampleTombstoneSql(alias) {
  return `${alias}.deleted=1 AND EXISTS (
    SELECT 1 FROM people p
    JOIN sync_shadow s ON s.entity='voice_sample' AND s.item_id=${alias}.item_id
    WHERE p.deleted_at IS NOT NULL AND p.id=json_extract(s.fields,'$.person_id')
  )`;
}
function pauseVoiceSampleSync(db) {
  const tombstone = forgottenSampleTombstoneSql("sync_dirty");
  db.prepare(
    `UPDATE sync_dirty SET held_reason='policy_paused'
     WHERE entity='voice_sample' AND NOT (${tombstone})`
  ).run();
  db.prepare(
    `UPDATE sync_dirty SET held_reason=NULL
     WHERE entity='voice_sample' AND held_reason='policy_paused' AND ${tombstone}`
  ).run();
}

// A missing policy key means the category is on, except voice samples.
// syncVoiceSamples must be exactly true. A missing or false key keeps samples
// on the device. Samma Cloud stays off until those samples are end-to-end
// encrypted, even when the library sets the key.
function voiceSamplesEnabled(binding) {
  if (!binding) return false;
  let policy = {};
  try {
    policy = JSON.parse(binding.policy || "{}");
  } catch {
    policy = {};
  }
  if (policy.syncVoiceSamples !== true) return false;
  let backend = {};
  try {
    backend = JSON.parse(binding.backend || "{}");
  } catch {
    backend = {};
  }
  return backend.mode !== "cloud";
}

// The editor's client_transcription_id also identifies its local usage event.
// Keep it stable and advance only the library identity in membership.
function reenrollHistory(db, binding, localId = null) {
  const rows = db
    .prepare(
      `SELECT r.id,r.client_transcription_id FROM transcriptions r
       JOIN sync_evicted e ON e.entity='dictation' AND e.item_id=r.client_transcription_id
       WHERE e.action='detach' AND r.deleted_at IS NULL AND r.account_id IS ?
         AND (r.account_id IS NOT NULL OR r.legacy_unattributed=0 OR ?)
         ${localId == null ? "" : "AND r.id=?"}
         AND NOT EXISTS (SELECT 1 FROM sync_membership WHERE entity='dictation' AND local_id=r.id)`
    )
    .all(binding.account_id, Number(legacyOwned(db)), ...(localId == null ? [] : [localId]));
  for (const row of rows) {
    const id = nextLife(db, "dictation", row.client_transcription_id, binding.library_id);
    addMembership(db, "dictation", row.id, id, binding.library_id);
    markDirty(db, "dictation", id);
  }
}

function storePolicy(db, binding, policy, rev) {
  const enabled = policy.dictation_history !== false;
  const samples = voiceSamplesEnabled({ ...binding, policy: JSON.stringify(policy) });
  db.prepare("UPDATE sync_binding SET policy=?,policy_rev=?").run(JSON.stringify(policy), rev);
  if (!samples) pauseVoiceSampleSync(db);
  if (enabled === historyEnabled(binding)) return;
  if (!enabled) {
    db.exec("UPDATE sync_dirty SET held_reason='policy_paused' WHERE entity='dictation'");
    return;
  }
  // A newer on decision cancels any remaining purge. Re-diff retained
  // members against their shadows, including edits made during a purge.
  db.exec(`UPDATE sync_binding SET purge_history=0;
    DELETE FROM sync_dirty WHERE purge AND NOT EXISTS (
      SELECT 1 FROM sync_membership m WHERE m.entity='dictation' AND m.item_id=sync_dirty.item_id);
    UPDATE sync_dirty SET held_reason=NULL,purge=0 WHERE entity='dictation'
      AND (held_reason='policy_paused' OR purge);`);
  reenrollHistory(db, binding);
}

// Cut over after the last pull page and its blobs have been applied. A live
// shadow can outlast membership when retention removes the editor row.
function queuePurge(db) {
  db.exec(`INSERT INTO sync_dirty(entity,item_id,purge)
    SELECT entity,item_id,1 FROM sync_shadow WHERE entity='dictation' AND NOT deleted AND seq>0
    ON CONFLICT(entity,item_id) DO UPDATE SET purge=1,held_reason=NULL,generation=generation+1;
    UPDATE sync_binding SET purge_history=0;`);
}

module.exports = {
  historyEnabled,
  voiceSamplesEnabled,
  forgottenSampleTombstoneSql,
  pauseVoiceSampleSync,
  storePolicy,
  reenrollHistory,
  queuePurge,
};
