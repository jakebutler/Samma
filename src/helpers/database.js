const Database = require("better-sqlite3");
const { dictionaryWordKey } = require("../utils/dictionaryWordKey");
const {
  NOTE_TEXT_FIELDS,
  SUMMARY_CLEARED_METADATA,
  SUMMARY_METADATA,
  clearedNoteFields,
  hasNoteRevision,
} = require("./noteFieldSync");
const path = require("path");
const fs = require("fs");
const { randomUUID } = require("crypto");
const { nextMessage, orderedMessages } = require("./sync/chatOrder");
const { isDeepStrictEqual } = require("util");
const noteUndo = require("./noteUndo");
const { isId: isTutorialId, fail: tutorialFail } = require("./tutorialDraftStorage");
const debugLogger = require("./debugLogger");
const { buildNoteSearchQuery } = require("./noteSearch");
const { normalizeStoredSpeakerCount } = require("./speakerCount");
const { parseEventTime } = require("./calendarAvailability");
// An explicit zone marks an instant this app captured at dictation time. A
// naive timestamp may instead be a sync artifact: upsertTranscriptionFromCloud
// keeps the cloud created_at but lets timestamp default to the local pull, so
// a naive value must never outrank created_at when dating a historical row.
const { hasExplicitTimeZone, parseDbTimestamp, toDbTimestamp } = require("./dbTimestamp");
const {
  BUILTIN_ACTIONS,
  GENERATE_NOTES_KEY,
  LEGACY_DETAILED_NOTES,
  NOTE_ACTION_LIMITS,
} = require("./builtinActions");
const { normalizeSections } = require("./templatePrompts");
const {
  ANALYTICS_COUNTER_VERSION,
  ANALYTICS_HISTORY_BACKFILL_VERSION,
  ANALYTICS_HISTORICAL_COUNTER_VERSION,
  countSpokenWords,
  inferHistoricalAnalyticsMode,
  localDateKey,
  summarizeAnalyticsDays,
} = require("./analytics");
const { EMBEDDING_VERSION } = require("../constants/speakerDetection.json");
const { isPersonId, isRoomContact, preferredPersonIdsForInvite } = require("./speakerIdentity.js");
const {
  peoplePresentFromTranscript,
  readPeoplePresentField,
  summaryHashIfHiddenChange,
} = require("./peoplePresent.js");

function peoplePresentColumn(value) {
  if (value == null || value === "") return null;
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    const people = readPeoplePresentField(parsed);
    return people == null ? null : JSON.stringify(people);
  } catch {
    return null;
  }
}
const {
  recognizeVoice,
  planLegacySamples,
  legacyOwnerAccount,
  embeddingFromBuffer,
  isRecorderSelf,
} = require("./voiceLedger");
const { createVoiceLedgerStore } = require("./voiceLedgerStore");
const {
  planSpeakerCorrection,
  SPEAKER_FIELDS,
  deriveSegmentBounds,
} = require("./speakerCorrection");
const { planCorrectionSweep } = require("./speakerCorrectionSweep");
const { app } = require("electron");

// Server-enforced trigger cap (samma-api); enforced here so one oversized
// trigger can't 400 the whole sync batch.
const MAX_SNIPPET_TRIGGER_LENGTH = 100;
// Skill changes are stamped to the millisecond: a pull compares them with the server's own.
const SKILL_NOW = "strftime('%Y-%m-%d %H:%M:%f', 'now')";
// A skill state write that changes something Cloud backup carries (or brings a removed name
// back). SQLite evaluates it against the row as it was before the update.
const SKILL_CHANGED =
  "(deleted_at IS NOT NULL OR (@enabled IS NOT NULL AND enabled IS NOT @enabled) OR " +
  "(@contentHash IS NOT NULL AND content_hash IS NOT @contentHash))";

// Personal tables whose rows are unique per account by a case-insensitive key.
const PERSONAL_ROW_KEYS = { custom_dictionary: "word", snippets: "trigger" };
const PERSONAL_ROW_TABLES = [
  "transcriptions",
  "agent_conversations",
  "custom_dictionary",
  "snippets",
];
// Tables whose rows name the account they belong to.
const ACCOUNT_OWNED_TABLES = [
  "notes",
  "folders",
  ...PERSONAL_ROW_TABLES,
  "analytics_events",
  "actions",
  "space_accounts",
];
const { foldKey } = require("./foldKey");

// One row per folded key from rows that may hold several casings of it: the
// account's own row over an unattributed one, a live row over a tombstone.
function rowsByFoldedKey(rows, key) {
  const rank = (row) => (row.account_id ? 2 : 0) + (row.deleted_at ? 0 : 1);
  const byKey = new Map();
  for (const row of rows) {
    const folded = foldKey(row[key]);
    const current = byKey.get(folded);
    if (!current || rank(row) > rank(current)) byKey.set(folded, row);
  }
  return byKey;
}

// legacy_unattributed: 0 is a row written since attribution; the others are from
// before it, so nobody knows whose they are. A row this device uploaded for
// whichever account synced first has a cloud id that says nothing about that.
const LEGACY_UNATTRIBUTED = 1;

// Text a local writer creates is the user's: recording it as a set lets
// conflict Keep tell it from text this device merely pulled. A blank stays
// unmarked, as it never clears anything.
function typedTextOperation(text) {
  return typeof text === "string" && text.trim() ? "set" : null;
}

const NOTE_FOLDER_DELETE_PENDING_SQL = `EXISTS (
  SELECT 1 FROM optimistic_folder_delete_rows r
  WHERE r.entity_type = 'note' AND r.entity_id = n.id
) AS folder_delete_pending`;

// What a pulled delete decided from. Every local write moves sync_status or
// updated_at (or deleted_at, or the identity), so a row that still matches
// holds nothing written after the pull read it.
const NOTE_PULLED_DELETE_FIELDS = [
  "client_note_id",
  "cloud_id",
  "sync_status",
  "deleted_at",
  "updated_at",
];
const FOLDER_ACK_FIELDS = [
  "client_folder_id",
  "name",
  "is_default",
  "sort_order",
  "space_id",
  "parent_folder_id",
  "created_at",
  "updated_at",
  "sync_status",
  "deleted_at",
  "left_team",
];
const DEFAULT_FOLDER_NAMES = ["Personal", "Meetings", "Videos"];
// Note-create outcomes that leave the row bound to a cloud row.
const CLOUD_BOUND_ACK_OUTCOMES = new Set(["synced", "pending", "awaiting-cloud"]);

// A cloud-backed note whose only unsent change is the link to a folder that just
// got its first cloud id. Any local edit overwrites this with 'pending', so a row
// holding it has nothing a newer cloud copy could conflict with.
const FOLDER_LINK_PENDING = "folder_link_pending";
// updateNote's refusal of a write into a deleted note.
const NOTE_DELETED = "note_deleted";

// Notes holding work the server may not have: the private fork of a removed or
// revoked container keeps these and nothing else.
const NOTE_HAS_UNSENT_WORK = `deleted_at IS NULL AND (sync_status NOT IN ('synced', '${FOLDER_LINK_PENDING}') OR cloud_id IS NULL)`;

// Validates and normalizes the editable fields of a note template or action.
function resolveActionFields(kind, fields) {
  const name = (fields.name || "").trim();
  const description = (fields.description || "").trim();
  const prompt = (fields.prompt || "").trim();
  const sections = kind === "template" ? normalizeSections(fields.sections) : [];
  const output = kind === "action" ? fields.output || "chat" : null;
  if (!name) return { error: "Name is required" };
  if (kind === "action" && !prompt) return { error: "Action prompt is required" };
  if (kind === "template" && !prompt && sections.length === 0) {
    return { error: "A template needs instructions or a section" };
  }
  if (output !== null && output !== "summary" && output !== "chat") {
    return { error: "Unknown action output" };
  }
  const limits = NOTE_ACTION_LIMITS;
  if (
    name.length > limits.name ||
    description.length > limits.description ||
    prompt.length > limits.prompt ||
    sections.length > limits.sections ||
    sections.some(
      (section) =>
        section.heading.length > limits.heading || section.instruction.length > limits.instruction
    )
  ) {
    return { error: "Too long" };
  }
  return {
    name,
    description,
    prompt,
    sections: sections.length > 0 ? JSON.stringify(sections) : null,
    output,
  };
}

function toActionItem(row) {
  if (!row) return null;
  let sections = null;
  try {
    sections = row.sections ? JSON.parse(row.sections) : null;
  } catch {
    sections = null;
  }
  // Destinations are fixed by built-in identity, never by editable copy or stored output.
  const builtin = BUILTIN_ACTIONS.find((action) => action.translationKey === row.translation_key);
  const output =
    row.kind === "template" ? null : builtin?.output === "summary" ? "summary" : "chat";
  return {
    ...row,
    // An account's copy of a built-in stores a random UUID; report its stable key,
    // which the device rows already store. Legacy duplicates keep their own ids.
    client_id: row.is_builtin && row.account_id != null ? row.translation_key : row.client_id,
    sections,
    output,
  };
}

function rowMatchesSnapshot(row, snapshot, fields) {
  return fields.every((field) => {
    const fallback = field.endsWith("_edit_generation") ? 0 : null;
    const expected = snapshot[field] === undefined ? fallback : snapshot[field];
    return row[field] === expected;
  });
}

// An optimistically deleted folder still holds its server-side name until the
// DELETE is confirmed, so it must keep blocking reuse of that name.
const FOLDER_NAME_TAKEN_FILTER = `(deleted_at IS NULL OR EXISTS (
  SELECT 1 FROM optimistic_folder_delete_rows r
  WHERE r.folder_id = folders.id AND r.entity_type = 'folder'
))`;

// A space's container chats: its root chats, plus every chat in a folder it
// holds now. Folder chats match only through their folder, because a folder
// moved to another space (locally before its chats followed it, or by a pull)
// leaves a stale space_id on them, and container chats never sync, so
// retiring one by that stale space deletes it for good. Binds the space twice.
const SPACE_CONTAINER_CONVERSATION_FILTER = `((space_id = ? AND folder_id IS NULL)
  OR folder_id IN (SELECT id FROM folders WHERE space_id = ?))`;

// A folder's notes, including its subfolders' notes. Binds the folder twice.
const FOLDER_SUBTREE_NOTE_FILTER = `(folder_id = ?
  OR folder_id IN (SELECT id FROM folders WHERE parent_folder_id = ?))`;

// D31: a team row the cloud already holds never becomes private by a move, which would keep its
// cloud identity in a Private. Copy to Private makes a private copy instead. Forks drop the cloud
// link in the same write and aren't moves.
function teamRowSyncedRefusal() {
  return {
    success: false,
    code: "team_row_synced",
    error: "A teamspace note or folder the cloud already has can't move to Private",
  };
}

function reservedSubfolderNameRefusal(name) {
  return {
    success: false,
    code: "reserved_folder_name",
    error: `Subfolders in Private can't use a default folder's name (${DEFAULT_FOLDER_NAMES.join(", ")})`,
    reservedName: name,
  };
}

// The default folders a private space gets the first time a note needs one.
const PRIVATE_DEFAULT_FOLDERS = [
  { name: "Personal", sortOrder: 0 },
  { name: "Meetings", sortOrder: 1 },
];

function workspaceIdOrNull(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

// A meeting synced by both a REST provider (Google/Microsoft) and Apple
// (Calendar.app mirrors the same accounts) would double-fire reminders and
// duplicate UI rows; suppress the Apple copy when a REST row occupies the same
// time slot + title (REST rows have richer conference data). datetime()
// normalizes the providers' timestamp formats (Google stores offset-form
// RFC3339, Apple/Microsoft store UTC "Z" form). All-day rows pair by local
// days instead: REST providers store plain dates (the end exclusive) while the
// Apple helper writes local instants, ending at either the next midnight or
// the last second of the final day — one second later is the exclusive end
// day in both cases. REST rows are never collapsed — Google and Microsoft are
// never mirrors of each other.
const ALL_DAY_FIRST_DAY = `CASE WHEN length(start_time) = 10 THEN start_time
  ELSE date(start_time, 'localtime') END`;
const ALL_DAY_END_DAY = `CASE WHEN length(end_time) = 10 THEN end_time
  ELSE date(end_time, '+1 second', 'localtime') END`;
const MIRROR_SLOT = `CASE WHEN is_all_day THEN 'day:' || ${ALL_DAY_FIRST_DAY} || '|' || ${ALL_DAY_END_DAY}
  ELSE datetime(start_time) || '|' || datetime(end_time) END`;

function dedupedEventsQuery(where) {
  return `SELECT * FROM (
    SELECT *, MAX(provider != 'apple') OVER (
      PARTITION BY ${MIRROR_SLOT}, COALESCE(summary, '')
    ) AS has_synced
    FROM calendar_events
    WHERE ${where}
  ) WHERE provider != 'apple' OR has_synced = 0 ORDER BY datetime(start_time) ASC`;
}

function stripDedupeColumn({ has_synced: _hasSynced, ...event }) {
  return event;
}

// Whitelist for provider-scoped SQL against the per-provider calendars tables.
const CALENDARS_TABLE_BY_PROVIDER = {
  google: "google_calendars",
  microsoft: "microsoft_calendars",
};

const AVAILABILITY_PROVIDERS = new Set(["google", "microsoft", "apple"]);
const SELECTED_CALENDAR_EVENT_FILTER = `(
  (provider = 'google' AND EXISTS (
    SELECT 1 FROM google_calendars WHERE google_calendars.id = calendar_events.calendar_id
      AND google_calendars.is_selected = 1
  )) OR
  (provider = 'microsoft' AND EXISTS (
    SELECT 1 FROM microsoft_calendars WHERE microsoft_calendars.id = calendar_events.calendar_id
      AND microsoft_calendars.is_selected = 1
  )) OR
  (provider = 'apple' AND EXISTS (
    SELECT 1 FROM apple_calendars WHERE apple_calendars.id = calendar_events.calendar_id
  ))
)`;

// A contacts row's source: "google:<account email>", "microsoft:<account
// email>", "apple", or "manual" (added by hand to a note).
function contactSource(provider, accountEmail = null) {
  return accountEmail ? `${provider}:${accountEmail}` : provider;
}

// Limits a note query to a list of space ids (the spaces the active workspace
// shows). Without a list nothing is filtered; an empty list matches nothing.
function noteSpaceListCondition(column, spaceIds) {
  if (!Array.isArray(spaceIds)) return null;
  const ids = spaceIds.filter((id) => Number.isInteger(id));
  return {
    sql: `${column} IN (SELECT value FROM json_each(?))`,
    param: JSON.stringify(ids),
  };
}

class DatabaseManager {
  get db() {
    return this._connection;
  }

  // Persistent SQLite triggers call connection-local functions on every handle.
  set db(connection) {
    if (connection instanceof Database) require("./sync/journal").registerJournal(connection);
    this._connection = connection;
  }

  constructor() {
    this.db = null;
    this.activeAccountId = null;
    this.pendingAccountRepairNoteIds = new Set();
    // The active account's active and default workspace, as the renderer last
    // said. The account set at launch starts from its last accepted scope
    // (D40), since a login launch has no control panel to publish one; an
    // account change in a running session starts from none (D43).
    this.activeWorkspaceId = null;
    this.defaultWorkspaceId = null;
    this._accountTrackedSince = Date.now();
    this._accountChanges = [];
    // Rows of copies merged at launch, so their old mirror files can be checked
    // against them once the mirror starts.
    this.mergedNotes = [];
    this.initDatabase();
  }

  takeAccountRepairNotes() {
    if (!this.db || this.pendingAccountRepairNoteIds.size === 0) return [];
    const notes = this.db
      .prepare(
        "SELECT * FROM notes WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL"
      )
      .all(JSON.stringify([...this.pendingAccountRepairNoteIds]));
    this.pendingAccountRepairNoteIds.clear();
    return notes;
  }

  // atLaunch: the account main.js restores before any window opens. Only then
  // is the account's saved workspace scope applied (D43).
  setActiveAccountId(accountId, { atLaunch = false } = {}) {
    const next =
      typeof accountId === "string" && accountId.trim().length > 0 ? accountId.trim() : null;
    const journal = require("./sync/journal");
    if (next !== this.activeAccountId && journal.hasJournal(this.db)) {
      const binding = journal.activeBinding(this.db);
      if (binding && binding.account_id !== next)
        return journal.withAccountChange(this.db, () => this._setActiveAccount(next, atLaunch), {
          rescopingBinding: true,
        });
    }
    return this._setActiveAccount(next, atLaunch);
  }

  _setActiveAccount(next, atLaunch) {
    if (next !== this.activeAccountId) {
      this._accountChanges.push({ at: Date.now(), previous: this.activeAccountId });
      if (next) {
        this.db.prepare("INSERT OR IGNORE INTO device_accounts (account_id) VALUES (?)").run(next);
      }
      // Those were the last account's workspaces. Until the renderer names this
      // account's, its notes go to its default private space. At launch, where
      // they went when it last named them: the renderer reopens that workspace,
      // and a login launch may never open a window to say so. A workspace lost
      // since gets a Private the next successful list relocates (D18). In a
      // running session the renderer forgets its own choice on an account
      // change and opens the default, so main forgets too.
      const saved = next && atLaunch ? this._savedWorkspaceScope(next) : null;
      this.activeWorkspaceId = saved?.activeWorkspaceId ?? null;
      this.defaultWorkspaceId = saved?.defaultWorkspaceId ?? null;
    }
    this.activeAccountId = next;
  }

  // A server list can disprove an unclaimed cloud default in any workspace.
  // Those workspaces need their own defaults too; unaffected empty spaces
  // keep the usual lazy seeding behavior.
  ensureAccountDefaultFolders(foreignCloudIds = []) {
    try {
      if (!this.db) return;
      const foreign = this.activeAccountId ? foreignCloudIds : [];
      const affectedDefaults = this.db
        .prepare(
          `SELECT spaces.id AS space_id, folders.name, folders.sort_order
           FROM spaces JOIN folders ON folders.space_id = spaces.id
           WHERE spaces.kind = 'private' AND spaces.account_id = ? AND spaces.deleted_at IS NULL
             AND folders.account_id IS NULL AND folders.is_default = 1 AND folders.deleted_at IS NULL
             AND folders.cloud_id IN (SELECT value FROM json_each(?))`
        )
        .all(this.activeAccountId, JSON.stringify(foreign));
      const spaceIds = new Set([
        this.getPrivateSpaceId(),
        ...affectedDefaults.map(({ space_id }) => space_id),
      ]);
      const changedNoteIds = this.db.transaction(() => {
        // Legacy defaults such as Videos are replaced only where one exists.
        const insert = this.db.prepare(
          `INSERT INTO folders (name, is_default, sort_order, client_folder_id, sync_status, space_id, account_id)
           VALUES (?, 1, ?, ?, 'synced', ?, ?)`
        );
        for (const folder of affectedDefaults) {
          if (
            this._privateFolderNamed(folder.space_id, this.activeAccountId, folder.name, foreign) !=
            null
          ) {
            continue;
          }
          insert.run(
            folder.name,
            folder.sort_order,
            randomUUID(),
            folder.space_id,
            this.activeAccountId
          );
        }
        for (const spaceId of spaceIds) this.ensureDefaultFolders(spaceId, foreign);
        return this._rehomeStrandedPrivateNotes();
      })();
      changedNoteIds.forEach((id) => this.pendingAccountRepairNoteIds.add(id));
    } catch (error) {
      debugLogger.error("Error seeding default folders", { error: error.message }, "database");
    }
  }

  setActiveWorkspaceScope({ activeWorkspaceId = null, defaultWorkspaceId = null } = {}) {
    this.activeWorkspaceId = workspaceIdOrNull(activeWorkspaceId);
    this.defaultWorkspaceId = workspaceIdOrNull(defaultWorkspaceId);
    this._saveWorkspaceScope();
  }

  // Keeps the active account's scope for its next launch (D40; a sign-in in a
  // running session starts from none, D43).
  _saveWorkspaceScope() {
    if (!this.activeAccountId) return;
    try {
      this.db
        .prepare(
          `INSERT INTO account_workspace_scopes (account_id, active_workspace_id, default_workspace_id, updated_at)
           VALUES (?, ?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(account_id) DO UPDATE SET
             active_workspace_id = excluded.active_workspace_id,
             default_workspace_id = excluded.default_workspace_id,
             updated_at = excluded.updated_at`
        )
        .run(this.activeAccountId, this.activeWorkspaceId, this.defaultWorkspaceId);
    } catch (error) {
      debugLogger.warn("Saving the workspace scope failed", { error: error.message }, "spaces");
    }
  }

  _savedWorkspaceScope(accountId) {
    try {
      const row = this.db
        .prepare(
          "SELECT active_workspace_id, default_workspace_id FROM account_workspace_scopes WHERE account_id = ?"
        )
        .get(accountId);
      if (!row) return null;
      return {
        activeWorkspaceId: workspaceIdOrNull(row.active_workspace_id),
        defaultWorkspaceId: workspaceIdOrNull(row.default_workspace_id),
      };
    } catch (error) {
      debugLogger.warn("Reading the workspace scope failed", { error: error.message }, "spaces");
      return null;
    }
  }

  // Whose personal rows are in view. Signed out, the only account this device
  // has ever had keeps its history, words, snippets and chats; once a second
  // account has signed in here, signed out shows unattributed rows alone. New
  // rows, claims and sync belong to the signed-in account, never to this one.
  _visibleAccountId() {
    if (this.activeAccountId) return this.activeAccountId;
    const accounts = this.db.prepare("SELECT account_id FROM device_accounts LIMIT 2").all();
    return accounts.length === 1 ? accounts[0].account_id : null;
  }

  getAccountScope() {
    return { accountId: this.activeAccountId, visibleAccountId: this._visibleAccountId() };
  }

  // A dictation belongs to whoever was signed in when it was spoken, not whoever
  // is when its processing finishes. A time from before this launch (a recovered
  // recording) can't be placed, so it reads as the active account.
  _accountSpokenUnder(occurredAt) {
    const spokenAt = Date.parse(occurredAt);
    if (!(spokenAt >= this._accountTrackedSince)) return this.activeAccountId;
    const change = this._accountChanges.find(({ at }) => spokenAt < at);
    return change ? change.previous : this.activeAccountId;
  }

  // Only an account that has left counts: a guest who signs in mid-dictation,
  // or a launch that restores its account a moment late, changed nobody.
  accountChangedSince(occurredAt) {
    const spokenUnder = this._accountSpokenUnder(occurredAt);
    return spokenUnder !== null && spokenUnder !== this.activeAccountId;
  }

  // A private note or folder with no account (written signed out, or from
  // before attribution) is seen where it sits: in the stand-in while signed
  // out, in the account's own private spaces while signed in. Never in
  // another account's, and never in the stand-in once someone signs in.
  _accountScopeCondition(tableName) {
    return {
      sql: `((${tableName}.account_id IS NULL AND EXISTS (
        SELECT 1 FROM spaces account_scope_space
        WHERE account_scope_space.id = ${tableName}.space_id
          AND account_scope_space.kind = 'private'
          AND ((? IS NULL AND account_scope_space.account_id IS NULL
                AND account_scope_space.workspace_id IS NULL)
            OR account_scope_space.account_id = ?)
      )) OR ${tableName}.account_id = ? OR EXISTS (
        SELECT 1
        FROM spaces account_scope_space
        JOIN space_accounts account_scope_membership
          ON account_scope_membership.space_id = account_scope_space.id
        WHERE account_scope_space.id = ${tableName}.space_id
          AND account_scope_space.kind = 'team'
          AND account_scope_membership.account_id = ?
      ))`,
      params: [
        this.activeAccountId,
        this.activeAccountId,
        this.activeAccountId,
        this.activeAccountId,
      ],
    };
  }

  // A folder whose cloud delete is still waiting holds its rows where they
  // were. One the private-space split left in the stand-in, because several
  // accounts used it, stays within reach of each account that has a note or
  // chat in it, so that account's delete can still finish or roll back. Only
  // the delete paths ask for it.
  _folderScopeCondition(tableName, { pendingDelete = false } = {}) {
    const accountScope = this._accountScopeCondition(tableName);
    if (!pendingDelete) return accountScope;
    return {
      sql: `(${accountScope.sql} OR (${tableName}.account_id IS NULL
        AND ${tableName}.deleted_at IS NOT NULL AND EXISTS (
          SELECT 1 FROM spaces pending_delete_space
          WHERE pending_delete_space.id = ${tableName}.space_id
            AND pending_delete_space.kind = 'private'
            AND pending_delete_space.account_id IS NULL
        ) AND (EXISTS (
          SELECT 1 FROM notes pending_delete_note
          WHERE pending_delete_note.folder_id = ${tableName}.id
            AND pending_delete_note.account_id = ?
        ) OR EXISTS (
          SELECT 1 FROM agent_conversations pending_delete_chat
          WHERE pending_delete_chat.folder_id = ${tableName}.id
            AND pending_delete_chat.account_id = ?
        ))))`,
      params: [...accountScope.params, this.activeAccountId, this.activeAccountId],
    };
  }

  // A device-owned (NULL account) private row stops being device-owned once
  // it is bound to a cloud row: that cloud row lives only in the active
  // account, so another local account would see a folder or note it can
  // neither sync nor tell apart from its own copy. A same-named folder the
  // account already owns keeps the row device-owned rather than colliding.
  _claimLegacyPrivateRow(table, id) {
    if (!this.activeAccountId) return;
    const nameGuard =
      table === "folders"
        ? `AND NOT EXISTS (
             SELECT 1 FROM folders owned
             WHERE owned.space_id = folders.space_id AND owned.name = folders.name
               AND owned.account_id = ? AND owned.deleted_at IS NULL
           )`
        : "";
    const { changes } = this.db
      .prepare(
        `UPDATE ${table} SET account_id = ?
         WHERE id = ? AND account_id IS NULL AND cloud_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM spaces WHERE spaces.id = ${table}.space_id AND spaces.kind = 'private')
           ${nameGuard}`
      )
      .run(this.activeAccountId, id, ...(table === "folders" ? [this.activeAccountId] : []));
    if (table === "folders" && changes > 0) this._claimFolderNotes(id, this.activeAccountId);
  }

  // A folder's ownership only claims notes whose own cloud owner agrees.
  // Unpushed notes may be the only copy and must outlive the account.
  _claimFolderNotes(folderId, accountId) {
    this.db
      .prepare(
        `UPDATE notes SET account_id = ?
         WHERE folder_id = ? AND account_id IS NULL AND cloud_id IS NOT NULL
           AND owner_user_id = ?`
      )
      .run(accountId, folderId, accountId);
  }

  // A private space belongs to its account. The stand-in has none, so what
  // is written there belongs to whoever is signed in: nobody, normally.
  _accountIdForSpace(spaceId) {
    const space = this.db.prepare("SELECT kind, account_id FROM spaces WHERE id = ?").get(spaceId);
    if (space?.kind === "team") return null;
    return space?.account_id ?? this.activeAccountId;
  }

  // Transcriptions, chats, dictionary words and snippets are personal in every
  // space: each row belongs to the account that wrote or pulled it. Rows from
  // before attribution, or written signed out, carry no account and stay
  // visible to everyone, as they always were. A word or snippet the account
  // has its own row for hides the unattributed one with the same key (one
  // added while signed out), so the account never sees, pushes or merges two.
  _ownedRowScope(tableName, alias = tableName, accountId = this._visibleAccountId()) {
    if (!PERSONAL_ROW_KEYS[tableName]) {
      return {
        sql: `(${alias}.account_id IS NULL OR ${alias}.account_id = ?)`,
        params: [accountId],
      };
    }
    return {
      sql: `(${tableName}.account_id = ? OR (${tableName}.account_id IS NULL AND NOT ${this._ownedDuplicateSql(tableName)}))`,
      params: [accountId, accountId],
    };
  }

  // Uncorrelated, so SQLite folds the account's keys once per statement rather
  // than once per row it checks.
  _ownedDuplicateSql(tableName) {
    const key = PERSONAL_ROW_KEYS[tableName];
    return `fold_key(${tableName}.${key}) IN (SELECT fold_key(owned.${key}) FROM ${tableName} owned WHERE owned.account_id = ?)`;
  }

  // Deterministic, so SQLite may call it anywhere a built-in could go. The
  // indexes keep lower(): an index on an app-defined function would stop an
  // older build, which never registers it, from opening the database.
  _registerKeyFolding() {
    this.db.function("fold_key", { deterministic: true }, foldKey);
  }

  // Removing or renaming the account's word or snippet takes the hidden
  // signed-out copy of that key with it. Otherwise the copy would surface as
  // soon as the owned row is gone, and the next push would upload it to the
  // account's cloud. Only a copy no cloud has ever held goes.
  _dropHiddenDuplicates(tableName, keyValue) {
    const accountId = this._visibleAccountId();
    if (!accountId) return;
    const key = PERSONAL_ROW_KEYS[tableName];
    this.db
      .prepare(
        `DELETE FROM ${tableName}
         WHERE account_id IS NULL AND cloud_id IS NULL AND fold_key(${key}) = fold_key(?)
           AND ${this._ownedDuplicateSql(tableName)}`
      )
      .run(keyValue, accountId);
  }

  // Hard-deleting the account's word or snippet. A hidden copy someone's cloud
  // may hold can't be dropped, so a tombstone that nothing pushes keeps hiding
  // it. A row already tombstoned took the hidden copy with it when it was
  // removed, so one re-added since is left to surface.
  _hardDeleteKeyedRow(tableName, id, row) {
    const key = PERSONAL_ROW_KEYS[tableName];
    if (!row.deleted_at) this._dropHiddenDuplicates(tableName, row[key]);
    const hiddenCopy =
      row.account_id &&
      this.db
        .prepare(
          `SELECT 1 FROM ${tableName} WHERE account_id IS NULL AND cloud_id IS NOT NULL AND fold_key(${key}) = fold_key(?) LIMIT 1`
        )
        .get(row[key]);
    if (hiddenCopy) {
      this.db
        .prepare(
          `UPDATE ${tableName} SET deleted_at = COALESCE(deleted_at, datetime('now')), sync_status = 'synced' WHERE id = ?`
        )
        .run(id);
    } else {
      this.db.prepare(`DELETE FROM ${tableName} WHERE id = ?`).run(id);
    }
  }

  // Another local account has used this device if it signed in here or owns
  // anything here.
  hasOtherAccountRows() {
    if (!this.activeAccountId) return false;
    const tables = [...ACCOUNT_OWNED_TABLES, "device_accounts"];
    return Boolean(
      this.db
        .prepare(
          `${tables
            .map((table) => `SELECT 1 FROM ${table} WHERE account_id != ?`)
            .join(" UNION ALL ")} LIMIT 1`
        )
        .get(...tables.map(() => this.activeAccountId))
    );
  }

  // Signing in writes no row, so an account that came and went with nothing to
  // show is known only by this record. Accounts from before it existed are
  // known by their rows.
  _initDeviceAccounts() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_accounts (
        account_id TEXT PRIMARY KEY,
        first_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    for (const table of ACCOUNT_OWNED_TABLES) {
      this.db.exec(
        `INSERT OR IGNORE INTO device_accounts (account_id)
         SELECT DISTINCT account_id FROM ${table} WHERE account_id IS NOT NULL`
      );
    }
  }

  // Each account's last workspace scope main accepted (D40), so a launch with
  // no control panel files notes where that account's workspace shows them.
  _initWorkspaceScopes() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS account_workspace_scopes (
        account_id TEXT PRIMARY KEY,
        active_workspace_id TEXT,
        default_workspace_id TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  // Which accounts the cloud already answered "not yours" for, per backed-up
  // stand-in note, so each account asks once.
  _initStandInOwnershipChecks() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS stand_in_ownership_checks (
        note_id INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        checked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (note_id, account_id)
      )
    `);
  }

  // Signed-out rows normally join an account when they sync. These never sync
  // (failed or empty dictations, container chats), so they join at sign-in or
  // they'd stay visible to every later account.
  claimSignedOutLocalRows() {
    if (!this.activeAccountId) return;
    this.db
      .prepare(
        `UPDATE transcriptions SET account_id = ?
         WHERE account_id IS NULL AND legacy_unattributed = 0
           AND (status = 'failed' OR TRIM(COALESCE(text, '')) = '')`
      )
      .run(this.activeAccountId);
    this.db
      .prepare(
        `UPDATE agent_conversations SET account_id = ?
         WHERE account_id IS NULL AND legacy_unattributed = 0
           AND (space_id IS NOT NULL OR folder_id IS NOT NULL)`
      )
      .run(this.activeAccountId);
  }

  // With nobody else on this device, a row from before attribution that no cloud
  // holds can only be this account's, and nothing else could ever prove it. A row
  // with a cloud id waits for its own cloud to prove it, in case another account
  // left no other trace here. A twin of the account's own word or snippet stays
  // hidden. A twin of an unattributed one a cloud holds waits with it: claimed
  // first, it would hide that row from the pull that proves it.
  claimLegacyRowsOfOnlyAccount() {
    if (!this.activeAccountId || this.hasOtherAccountRows()) return;
    this.db.transaction(() => {
      for (const table of PERSONAL_ROW_TABLES) {
        const key = PERSONAL_ROW_KEYS[table];
        const noTwin = key
          ? `AND NOT ${this._ownedDuplicateSql(table)}
               AND fold_key(${table}.${key}) NOT IN (
                 SELECT fold_key(synced.${key}) FROM ${table} synced
                 WHERE synced.account_id IS NULL AND synced.cloud_id IS NOT NULL
               )`
          : "";
        this.db
          .prepare(
            `UPDATE ${table} SET account_id = ?
             WHERE account_id IS NULL AND legacy_unattributed != 0 AND cloud_id IS NULL
               ${noTwin}`
          )
          .run(this.activeAccountId, ...(key ? [this.activeAccountId] : []));
      }
    })();
  }

  _initPersonalRowAccounts() {
    for (const table of PERSONAL_ROW_TABLES) {
      try {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN account_id TEXT`);
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        // One step: a column added without its backfill is never backfilled,
        // since the next launch sees it and moves on.
        this.db.transaction(() => {
          this.db.exec(
            `ALTER TABLE ${table} ADD COLUMN legacy_unattributed INTEGER NOT NULL DEFAULT 0`
          );
          // Every row already here predates attribution, so its owner is unknown.
          this.db.exec(
            `UPDATE ${table} SET legacy_unattributed = ${LEGACY_UNATTRIBUTED} WHERE account_id IS NULL`
          );
        })();
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
    }

    // custom_dictionary was created with a column-level UNIQUE(word), which
    // SQLite can only drop by rebuilding the table. Every later column was
    // appended to the stored CREATE statement, so the copy keeps all of them.
    const autoIndex = this.db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'custom_dictionary' AND name LIKE 'sqlite_autoindex_custom_dictionary%'"
      )
      .get();
    if (autoIndex) {
      const { sql } = this.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'custom_dictionary'"
        )
        .get();
      const rebuiltSql = sql
        .replace(/\bword\s+TEXT\s+NOT\s+NULL\s+UNIQUE\b/i, "word TEXT NOT NULL")
        .replace(
          /CREATE TABLE\s+(IF NOT EXISTS\s+)?"?custom_dictionary"?/i,
          "CREATE TABLE custom_dictionary_rebuild"
        );
      // An unrecognized schema keeps the device-wide UNIQUE(word) rather than
      // failing the database open; two accounts then can't share a word.
      if (rebuiltSql === sql || /\bUNIQUE\b/i.test(rebuiltSql)) {
        debugLogger.error(
          "custom_dictionary has an unexpected schema; keeping UNIQUE(word)",
          {},
          "database"
        );
      } else {
        this._rebuildDictionaryWithoutWordUnique(rebuiltSql);
      }
    }
    for (const table of PERSONAL_ROW_TABLES) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_account_id ON ${table}(account_id)`);
    }
    // Every list read checks each unattributed row against the account's own.
    for (const [table, key] of Object.entries(PERSONAL_ROW_KEYS)) {
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_${table}_account_lower_${key} ON ${table}(account_id, lower(${key}))`
      );
    }
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_dictionary_account_word ON custom_dictionary(COALESCE(account_id, ''), word)"
    );
  }

  // Drops the table's own trigger and indexes; the caller and initDatabase
  // recreate them right after.
  _rebuildDictionaryWithoutWordUnique(rebuiltSql) {
    const sequence = this.db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'custom_dictionary'")
      .get();
    this.db.transaction(() => {
      this.db.exec(rebuiltSql);
      this.db.exec("INSERT INTO custom_dictionary_rebuild SELECT * FROM custom_dictionary");
      this.db.exec("DROP TABLE custom_dictionary");
      this.db.exec("ALTER TABLE custom_dictionary_rebuild RENAME TO custom_dictionary");
      // Keep AUTOINCREMENT from reusing the ids of words deleted before.
      if (sequence) {
        this.db.prepare("DELETE FROM sqlite_sequence WHERE name = 'custom_dictionary'").run();
        this.db
          .prepare(
            "INSERT INTO sqlite_sequence (name, seq) VALUES ('custom_dictionary', MAX(?, (SELECT COALESCE(MAX(id), 0) FROM custom_dictionary)))"
          )
          .run(sequence.seq);
      }
    })();
  }

  // Deleted here, with the DELETE still on its way (or held by a parent's).
  _folderDeletePending(folder) {
    return !!folder.deleted_at || this._isFolderDeleteHeld(folder.id);
  }

  _getFolderInAccountScope(id, { pendingDelete = false } = {}) {
    const folderScope = this._folderScopeCondition("folders", { pendingDelete });
    return (
      this.db
        .prepare(`SELECT * FROM folders WHERE id = ? AND ${folderScope.sql}`)
        .get(id, ...folderScope.params) || null
    );
  }

  // Names are unique per space across both levels, so the clash can sit somewhere
  // the user isn't looking; the UI says where. Released desktops collapse two
  // same-named folders in a space into one row, so this rule protects them too.
  _folderNameTaken(existing) {
    return {
      success: false,
      error: "A folder with that name already exists",
      takenName: existing.name,
      takenInFolderId: existing.parent_folder_id,
    };
  }

  // A Private's defaults are found by name at the top level, so no subfolder there
  // takes a default's name: it would keep the default from being made, here and on
  // the server, where names are unique per space across both levels too. A
  // teamspace has no defaults. Names compare as the uniqueness check compares them.
  _isReservedSubfolderName(spaceId, name) {
    return (
      DEFAULT_FOLDER_NAMES.includes(name) &&
      this.db.prepare("SELECT kind FROM spaces WHERE id = ?").get(spaceId)?.kind === "private"
    );
  }

  // Subfolders go one level deep: the parent is a live top-level folder in the
  // same space, and the folder being nested is neither a default nor a parent.
  _folderParentError(folder, parentFolderId, spaceId) {
    const parent = this._getFolderInAccountScope(parentFolderId);
    if (!parent || parent.deleted_at || parent.space_id !== spaceId || parent.id === folder?.id) {
      return "Parent folder not found";
    }
    if (parent.parent_folder_id != null) return "Subfolders cannot contain folders";
    if (!folder) return null;
    if (folder.is_default) return "Cannot nest default folders";
    return this.getSubfolders(folder.id).length
      ? "Folders that contain subfolders cannot be nested"
      : null;
  }

  // Child notes owned by another local account are invisible to the active
  // scope, so a folder removal must release them to the space root — never
  // delete them (or their conversations, speaker rows, or cloud tombstones)
  // with the folder. Run this before any statement that targets the folder's
  // children, so plain `folder_id = ?` filters only ever see in-scope rows.
  _releaseOutOfScopeChildNotes(folderId) {
    const accountScope = this._accountScopeCondition("notes");
    const outOfScopeIds = this.db
      .prepare(
        `SELECT id FROM notes
         WHERE folder_id = ? AND id NOT IN (
           SELECT id FROM notes WHERE folder_id = ? AND ${accountScope.sql}
         )`
      )
      .all(folderId, folderId, ...accountScope.params)
      .map((row) => row.id);
    if (outOfScopeIds.length === 0) return [];
    const placeholders = outOfScopeIds.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE notes
         SET folder_id = NULL, sync_status = 'pending', updated_at = datetime('now')
         WHERE id IN (${placeholders})`
      )
      .run(...outOfScopeIds);
    return this.db
      .prepare(`SELECT * FROM notes WHERE id IN (${placeholders})`)
      .all(...outOfScopeIds);
  }

  // Builds before _claimLegacyPrivateRow bound device-owned private rows to an
  // account's cloud without attributing them, so a second local account saw
  // the first one's default folders beside its own and saved notes into them.
  // Attribute pushed notes to their owner, and move notes out of folders that
  // can't be their account's. Folders stay device-owned: the server clears a
  // foreign folder and still syncs the note, so a note proves nothing, and only
  // an account's own folder list settles them. Idempotent; runs every launch.
  _repairCloudBoundLegacyRows() {
    const changedNoteIds = this.db.transaction(() => {
      // A pushed note's owner is the account's user id, which is the account id.
      const { changes } = this.db
        .prepare(
          `UPDATE notes SET account_id = owner_user_id
           WHERE account_id IS NULL AND cloud_id IS NOT NULL AND owner_user_id IS NOT NULL
             AND notes.space_id IN (SELECT id FROM spaces WHERE kind = 'private')`
        )
        .run();
      // Ledger initialization preceded this repair; discovered owners also
      // rule out sole-account visibility after the next account signs out.
      if (changes > 0) this._initDeviceAccounts();

      return this._rehomeStrandedPrivateNotes();
    })();
    changedNoteIds.forEach((id) => this.pendingAccountRepairNoteIds.add(id));
  }

  _rehomeStrandedPrivateNotes() {
    const strandedNotes = this.db
      .prepare(
        `SELECT notes.id, notes.account_id, notes.space_id, spaces.account_id AS space_account_id
         FROM notes
         JOIN spaces ON spaces.id = notes.space_id AND spaces.kind = 'private'
         LEFT JOIN folders ON folders.id = notes.folder_id
         WHERE notes.account_id IS NOT NULL AND notes.deleted_at IS NULL
           AND (
             spaces.account_id IS NOT notes.account_id
             OR (folders.space_id IS NOT notes.space_id AND folders.id IS NOT NULL)
             OR (folders.account_id IS NOT NULL AND folders.account_id != notes.account_id)
             OR (folders.account_id IS NULL AND folders.cloud_id IS NOT NULL AND EXISTS (
               SELECT 1 FROM folders own
               WHERE own.space_id = folders.space_id AND own.name = folders.name
                 AND own.account_id = notes.account_id AND own.deleted_at IS NULL
             ))
           )`
      )
      .all();
    const markPending = this.db.prepare(
      "UPDATE notes SET sync_status = 'pending', updated_at = datetime('now') WHERE id = ?"
    );
    const joinedBySpace = new Map();
    for (const note of strandedNotes) {
      const targetSpaceId =
        note.space_account_id === note.account_id
          ? note.space_id
          : this._defaultPrivateSpaceIdOf(note.account_id);
      if (!joinedBySpace.has(targetSpaceId)) joinedBySpace.set(targetSpaceId, new Map());
      this._placeStandInNote(
        note.id,
        targetSpaceId,
        note.account_id,
        joinedBySpace.get(targetSpaceId)
      );
      this.db
        .prepare(
          "UPDATE agent_conversations SET space_id = NULL, folder_id = NULL WHERE note_id = ?"
        )
        .run(note.id);
      markPending.run(note.id);
    }
    return strandedNotes.map((note) => note.id);
  }

  _releaseActiveSpaceMembershipIfShared(spaceId) {
    if (!this.activeAccountId) return false;
    const otherMembership = this.db
      .prepare(
        `SELECT 1 FROM space_accounts
         WHERE space_id = ? AND account_id != ?
         LIMIT 1`
      )
      .get(spaceId, this.activeAccountId);
    if (!otherMembership) return false;
    this.db
      .prepare("DELETE FROM space_accounts WHERE space_id = ? AND account_id = ?")
      .run(spaceId, this.activeAccountId);
    return true;
  }

  initDatabase() {
    try {
      const dbFileName =
        process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db";

      const dbPath = path.join(app.getPath("userData"), dbFileName);

      this.db = new Database(dbPath);
      require("./sync/journal").setDefaultOrigin(this.db, "maintenance");
      this._registerKeyFolding();
      // Install bound triggers only after both chat migrations are present.
      const hasPrivacy = this.db
        .pragma("table_info(agent_conversations)")
        .some((c) => c.name === "device_only");
      if (this.db.pragma("user_version", { simple: true }) >= 7 && hasPrivacy) {
        this._upgradeChatMessages();
        require("./sync/localSchema").createSyncSchema(this);
      }
      this.db.pragma("journal_mode = WAL");

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS transcriptions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          text TEXT NOT NULL,
          timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // Audio retention columns
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN raw_text TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN has_audio INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN audio_duration_ms INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN provider TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN model TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec(
          "ALTER TABLE transcriptions ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN error_message TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN error_code TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // Records the dictation intent (e.g. "translation") so retry/recover re-runs the same route.
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN route_kind TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS custom_dictionary (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          word TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS snippets (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          trigger TEXT NOT NULL,
          replacement TEXT NOT NULL,
          client_snippet_id TEXT,
          cloud_id TEXT,
          sync_status TEXT DEFAULT 'pending',
          deleted_at TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // A skill's content is its folder under userData/skills; this keeps its on/off state.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS skills (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          enabled INTEGER NOT NULL DEFAULT 1,
          content_hash TEXT,
          last_used_at DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL DEFAULT 'Untitled Note',
          content TEXT NOT NULL DEFAULT '',
          note_type TEXT NOT NULL DEFAULT 'personal',
          source_file TEXT,
          audio_duration_seconds REAL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN enhanced_content TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN enhancement_prompt TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN enhanced_at_content_hash TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN enhancement_template_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // Samma: the meeting type a manual override set (build spec section
      // 04). Null means classify from the calendar title.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN meeting_type TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      let addedSyncOperations = false;
      for (const definition of [
        "cloud_revision INTEGER",
        "cloud_create_rejected INTEGER NOT NULL DEFAULT 0",
        "cloud_create_pending TEXT",
        "content_sync_operation TEXT",
        "enhanced_content_sync_operation TEXT",
        "content_edit_generation INTEGER NOT NULL DEFAULT 0",
        "enhanced_content_edit_generation INTEGER NOT NULL DEFAULT 0",
      ]) {
        try {
          this.db.exec(`ALTER TABLE notes ADD COLUMN ${definition}`);
          if (definition.startsWith("content_sync_operation")) addedSyncOperations = true;
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }
      if (addedSyncOperations) this._markUnsyncedNoteTextAsSet();
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN cloud_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
          title,
          content,
          enhanced_content,
          content='notes',
          content_rowid='id'
        )
      `);

      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS notes_fts_insert AFTER INSERT ON notes BEGIN
          INSERT INTO notes_fts(rowid, title, content, enhanced_content)
          VALUES (new.id, new.title, new.content, new.enhanced_content);
        END
      `);

      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS notes_fts_update AFTER UPDATE ON notes BEGIN
          INSERT INTO notes_fts(notes_fts, rowid, title, content, enhanced_content)
          VALUES ('delete', old.id, old.title, old.content, old.enhanced_content);
          INSERT INTO notes_fts(rowid, title, content, enhanced_content)
          VALUES (new.id, new.title, new.content, new.enhanced_content);
        END
      `);

      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS notes_fts_delete AFTER DELETE ON notes BEGIN
          INSERT INTO notes_fts(notes_fts, rowid, title, content, enhanced_content)
          VALUES ('delete', old.id, old.title, old.content, old.enhanced_content);
        END
      `);

      this.db
        .prepare(
          `
        INSERT OR IGNORE INTO notes_fts(rowid, title, content, enhanced_content)
        SELECT id, COALESCE(title, ''), COALESCE(content, ''), COALESCE(enhanced_content, '')
        FROM notes
      `
        )
        .run();

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS folders (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          is_default INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      const folderCount = this.db.prepare("SELECT COUNT(*) as count FROM folders").get();
      if (folderCount.count === 0) {
        const seedFolder = this.db.prepare(
          "INSERT INTO folders (name, is_default, sort_order) VALUES (?, 1, ?)"
        );
        DEFAULT_FOLDER_NAMES.forEach((name, sortOrder) => seedFolder.run(name, sortOrder));
      }

      // Backfill folder_id only when the column is first added: on later
      // launches a NULL folder_id is a legitimate space-root note, not a
      // pre-folders row.
      let folderColumnAdded = true;
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN folder_id INTEGER REFERENCES folders(id)");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
        folderColumnAdded = false;
      }

      if (folderColumnAdded) {
        const personalFolder = this.db
          .prepare("SELECT id FROM folders WHERE name = 'Personal' AND is_default = 1")
          .get();
        if (personalFolder) {
          this.db
            .prepare("UPDATE notes SET folder_id = ? WHERE folder_id IS NULL")
            .run(personalFolder.id);
        }
      }

      // One-time seed (user_version 1): a pre-existing user-created "Videos"
      // folder stays untouched (never promoted to default); URL downloads route
      // to it by name. Guarded so a later delete/rename doesn't resurrect it as
      // an undeletable default on the next launch.
      if (this.db.pragma("user_version", { simple: true }) < 1) {
        const videosFolder = this.db.prepare("SELECT id FROM folders WHERE name = 'Videos'").get();
        if (!videosFolder) {
          const maxOrder = this.db.prepare("SELECT MAX(sort_order) as m FROM folders").get();
          this.db
            .prepare(
              "INSERT OR IGNORE INTO folders (name, is_default, sort_order) VALUES ('Videos', 1, ?)"
            )
            .run((maxOrder?.m ?? 1) + 1);
        }
        this.db.pragma("user_version = 1");
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS actions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          prompt TEXT NOT NULL,
          icon TEXT NOT NULL DEFAULT 'sparkles',
          is_builtin INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      try {
        this.db.exec("ALTER TABLE actions ADD COLUMN translation_key TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // Every row before these columns rewrote the AI summary from the note's
      // material, which is what a template does, so 'template' is the default.
      for (const column of [
        "client_id TEXT",
        "kind TEXT NOT NULL DEFAULT 'template'",
        "sections TEXT",
        "output TEXT",
      ]) {
        try {
          this.db.exec(`ALTER TABLE actions ADD COLUMN ${column}`);
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS agent_conversations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL DEFAULT 'Untitled',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS agent_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id INTEGER NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
          content TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_agent_messages_conversation ON agent_messages(conversation_id)"
      );

      try {
        this.db.exec("ALTER TABLE agent_messages ADD COLUMN metadata TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN archived_at DATETIME");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // Receipts for agent connector actions. Never holds message content:
      // destination labels, states and result links only.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS connector_actions (
          id TEXT PRIMARY KEY,
          account_id TEXT,
          connector TEXT NOT NULL,
          action TEXT NOT NULL,
          kind TEXT NOT NULL,
          destination_label TEXT,
          state TEXT NOT NULL,
          result_url TEXT,
          error_code TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_connector_actions_connector ON connector_actions(connector, created_at)"
      );
      // Destination labels name channels and people in someone's workspace,
      // so a receipt belongs to the Samma account that made it. Tables
      // created before the column existed gain it here.
      try {
        this.db.exec("ALTER TABLE connector_actions ADD COLUMN account_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_connector_actions_account ON connector_actions(account_id, connector, created_at)"
      );
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN cloud_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN note_id INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_agent_conversations_note ON agent_conversations(note_id)"
      );
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN space_id INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN folder_id INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_agent_conversations_container ON agent_conversations(space_id, folder_id)"
      );
      // A fork records the chat it was copied from, here and by the client id
      // every device shares, how many of its first messages it copied and the
      // text it was forked with. All but the local parent id sync.
      for (const column of [
        "parent_conversation_id INTEGER",
        "parent_client_conversation_id TEXT",
        "fork_message_count INTEGER",
        "fork_context TEXT",
      ]) {
        try {
          this.db.exec(`ALTER TABLE agent_conversations ADD COLUMN ${column}`);
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }
      require("./sync/actionSchema").ensureActionColumns(this.db);
      const builtinKeys = [
        ...BUILTIN_ACTIONS.map((action) => action.translationKey),
        LEGACY_DETAILED_NOTES.translationKey,
      ];
      this.db.transaction(() => {
        // The pre-rename releases persisted the typed reports under
        // "notes.actions.builtin.gransper*" keys (rows here, plus the notes
        // whose enhancement_template_id points at them). Re-key them to the
        // Samma keys before the unknown-key fallback below can turn them into
        // second AI Summaries. LIKE-filtered, so it is idempotent.
        const legacyTemplatePrefix = "notes.actions.builtin.gransper";
        const templatePrefix = "notes.actions.builtin.samma";
        this.db
          .prepare(
            `UPDATE actions SET translation_key = replace(translation_key, ?, ?), client_id = replace(client_id, ?, ?) WHERE is_builtin = 1 AND account_id IS NULL AND translation_key LIKE ?`
          )
          .run(
            legacyTemplatePrefix,
            templatePrefix,
            legacyTemplatePrefix,
            templatePrefix,
            `${legacyTemplatePrefix}%`
          );
        this.db
          .prepare(
            `UPDATE notes SET enhancement_template_id = replace(enhancement_template_id, ?, ?) WHERE enhancement_template_id LIKE ?`
          )
          .run(legacyTemplatePrefix, templatePrefix, `${legacyTemplatePrefix}%`);

        // Older builds rename unfamiliar keys. Recover even the retired key
        // before the unknown-key fallback can turn it into a second AI Summary.
        this.db
          .prepare(
            `UPDATE actions SET translation_key = client_id WHERE is_builtin = 1 AND account_id IS NULL AND client_id IN (${builtinKeys.map(() => "?").join(", ")}) AND translation_key IS NOT client_id`
          )
          .run(...builtinKeys);

        const hasStockContent = (row, action) => {
          if (row.sections === null) return action.previousPrompts.includes(row.prompt);
          if (row.prompt !== action.prompt) return false;
          try {
            return isDeepStrictEqual(JSON.parse(row.sections), action.sections);
          } catch {
            // Unrecognized data may be a customization; keep it.
            return false;
          }
        };
        // A customized AI Summary isn't the detailed template, so Detailed Notes stays.
        const summaryRow = this.db
          .prepare(
            "SELECT prompt, sections FROM actions WHERE is_builtin = 1 AND account_id IS NULL AND translation_key = ?"
          )
          .get(GENERATE_NOTES_KEY);
        const summaryIsStock =
          !summaryRow ||
          hasStockContent(
            summaryRow,
            BUILTIN_ACTIONS.find((action) => action.translationKey === GENERATE_NOTES_KEY)
          );

        const legacyRows = this.db
          .prepare(
            "SELECT * FROM actions WHERE is_builtin = 1 AND account_id IS NULL AND builtin_edited=0 AND translation_key = ?"
          )
          .all(LEGACY_DETAILED_NOTES.translationKey);
        const deleteLegacy = this.db.prepare("DELETE FROM actions WHERE id = ?");
        const settleLegacy = this.db.prepare(
          "UPDATE OR IGNORE actions SET client_id = COALESCE(client_id, ?), sort_order = ?, prompt = ?, sections = ? WHERE id = ?"
        );
        for (const row of legacyRows) {
          const stockContent = hasStockContent(row, LEGACY_DETAILED_NOTES);
          if (
            summaryIsStock &&
            stockContent &&
            row.name === LEGACY_DETAILED_NOTES.name &&
            row.description === LEGACY_DETAILED_NOTES.description &&
            row.icon === LEGACY_DETAILED_NOTES.icon
          ) {
            deleteLegacy.run(row.id);
          } else {
            // A previous flat default still moves to sections, keeping the user's name.
            const upgradesPrompt = stockContent && row.sections === null;
            settleLegacy.run(
              LEGACY_DETAILED_NOTES.translationKey,
              LEGACY_DETAILED_NOTES.sortOrder,
              upgradesPrompt ? LEGACY_DETAILED_NOTES.prompt : row.prompt,
              upgradesPrompt ? JSON.stringify(LEGACY_DETAILED_NOTES.sections) : row.sections,
              row.id
            );
          }
        }

        // Pre-2026 installs carry the default under an older key.
        this.db
          .prepare(
            `UPDATE actions SET translation_key = ? WHERE is_builtin = 1 AND account_id IS NULL AND builtin_edited=0 AND (translation_key IS NULL OR translation_key NOT IN (${builtinKeys.map(() => "?").join(", ")}))`
          )
          .run(GENERATE_NOTES_KEY, ...builtinKeys);
      })();

      // Built-ins: insert any that are missing, and roll a new default out to rows
      // that are still a previous flat default (never a user edit). A built-in's
      // kind and destination are fixed, regardless of prompt edits.
      const selectBuiltin = this.db.prepare(
        "SELECT id, name, description, prompt, sections,builtin_edited FROM actions WHERE is_builtin = 1 AND account_id IS NULL AND translation_key = ?"
      );
      const insertBuiltin = this.db.prepare(
        "INSERT INTO actions (name, description, prompt, icon, is_builtin, sort_order, translation_key, client_id, kind, sections, output) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)"
      );
      const upgradeBuiltin = this.db.prepare(
        "UPDATE actions SET prompt = ?, sections = ? WHERE id = ?"
      );
      const settleBuiltin = this.db.prepare(
        "UPDATE actions SET client_id = ?, kind = ?, sort_order = ?, output = ?, name = ?, description = ?, icon = ? WHERE id = ?"
      );
      for (const action of BUILTIN_ACTIONS) {
        const sections = action.sections ? JSON.stringify(action.sections) : null;
        const existing = selectBuiltin.get(action.translationKey);
        if (existing?.builtin_edited) {
          // Older databases can carry a user prompt from before actions had
          // typed destinations. Restore the built-in identity without replacing it.
          this.db
            .prepare(
              "UPDATE actions SET client_id=?,kind=?,output=? WHERE id=? AND (client_id IS NOT ? OR kind IS NOT ? OR output IS NOT ?)"
            )
            .run(
              action.translationKey,
              action.kind,
              action.output,
              existing.id,
              action.translationKey,
              action.kind,
              action.output
            );
          continue;
        }
        if (!existing) {
          insertBuiltin.run(
            action.name,
            action.description,
            action.prompt,
            action.icon,
            action.sortOrder,
            action.translationKey,
            action.translationKey,
            action.kind,
            sections,
            action.output
          );
          continue;
        }
        const upgradesPrompt =
          existing.sections === null && action.previousPrompts.includes(existing.prompt);
        if (upgradesPrompt) {
          upgradeBuiltin.run(action.prompt, sections, existing.id);
        }
        settleBuiltin.run(
          action.translationKey,
          action.kind,
          action.sortOrder,
          action.output,
          action.previousNames?.includes(existing.name) ? action.name : existing.name,
          (
            action.previousDescriptions?.length
              ? action.previousDescriptions.includes(existing.description)
              : upgradesPrompt
          )
            ? action.description
            : existing.description,
          action.icon,
          existing.id
        );
      }

      const actionsWithoutClientId = this.db
        .prepare("SELECT id FROM actions WHERE client_id IS NULL")
        .all();
      const setActionClientId = this.db.prepare("UPDATE actions SET client_id = ? WHERE id = ?");
      for (const row of actionsWithoutClientId) setActionClientId.run(randomUUID(), row.id);
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_actions_client_id ON actions(client_id) WHERE client_id IS NOT NULL"
      );

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS google_calendar_tokens (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          google_email TEXT NOT NULL UNIQUE,
          access_token TEXT NOT NULL,
          refresh_token TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          scope TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // Migration: add UNIQUE constraint to google_email if table already existed without it
      try {
        const tableInfo = this.db.pragma("index_list('google_calendar_tokens')");
        const hasUniqueEmail = tableInfo.some((idx) => {
          if (!idx.unique) return false;
          const cols = this.db.pragma(`index_info('${idx.name}')`);
          return cols.length === 1 && cols[0].name === "google_email";
        });
        if (!hasUniqueEmail) {
          this.db.exec(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_google_calendar_tokens_email ON google_calendar_tokens(google_email)"
          );
        }
      } catch (err) {
        debugLogger.error(
          "Migration: google_email unique index",
          { error: err.message },
          "database"
        );
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS google_calendars (
          id TEXT PRIMARY KEY,
          summary TEXT NOT NULL,
          description TEXT,
          background_color TEXT,
          is_selected INTEGER NOT NULL DEFAULT 1,
          sync_token TEXT,
          sync_token_expires_at INTEGER,
          account_email TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      try {
        this.db.exec("ALTER TABLE google_calendars ADD COLUMN account_email TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      try {
        this.db.exec("ALTER TABLE google_calendars ADD COLUMN sync_token_expires_at INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      try {
        this.db.exec(
          "ALTER TABLE google_calendars ADD COLUMN is_primary INTEGER NOT NULL DEFAULT 0"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS microsoft_calendar_tokens (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          microsoft_email TEXT NOT NULL UNIQUE,
          access_token TEXT NOT NULL,
          refresh_token TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          scope TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      try {
        this.db.exec("ALTER TABLE microsoft_calendar_tokens ADD COLUMN tenant_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE microsoft_calendar_tokens ADD COLUMN own_addresses TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS microsoft_calendars (
          id TEXT PRIMARY KEY,
          summary TEXT NOT NULL,
          background_color TEXT,
          is_selected INTEGER NOT NULL DEFAULT 1,
          is_primary INTEGER NOT NULL DEFAULT 0,
          sync_token TEXT,
          sync_token_expires_at INTEGER,
          account_email TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // One-time reset (user_version 2): pre-fix builds stored recurring
      // occurrences untitled when the series-master fetch failed, and delta
      // never re-delivers them; a forced full sync re-fetches them fixed.
      if (this.db.pragma("user_version", { simple: true }) < 2) {
        this.db.exec(
          "UPDATE microsoft_calendars SET sync_token = NULL, sync_token_expires_at = NULL"
        );
        this.db.pragma("user_version = 2");
      }

      // One-time reset (user_version 3): older builds stored rooms without a
      // resource flag, and incremental syncs never resend unchanged events; a
      // forced full sync stores them flagged, purges the rooms those builds
      // wrote to contacts and tags the contacts it sees with their source.
      if (this.db.pragma("user_version", { simple: true }) < 3) {
        this.db.exec("UPDATE google_calendars SET sync_token = NULL, sync_token_expires_at = NULL");
        this.db.exec(
          "UPDATE microsoft_calendars SET sync_token = NULL, sync_token_expires_at = NULL"
        );
        this.db.pragma("user_version = 3");
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS calendar_events (
          id TEXT PRIMARY KEY,
          calendar_id TEXT NOT NULL,
          summary TEXT,
          start_time TEXT NOT NULL,
          end_time TEXT NOT NULL,
          is_all_day INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'confirmed',
          availability_status TEXT NOT NULL DEFAULT 'unknown',
          self_response_status TEXT NOT NULL DEFAULT 'unknown',
          hangout_link TEXT,
          conference_data TEXT,
          organizer_email TEXT,
          attendees_count INTEGER DEFAULT 0,
          synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      try {
        this.db.exec(
          "ALTER TABLE calendar_events ADD COLUMN provider TEXT NOT NULL DEFAULT 'google'"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      let availabilitySchemaChanged = false;
      for (const column of ["availability_status", "self_response_status"]) {
        try {
          this.db.exec(
            `ALTER TABLE calendar_events ADD COLUMN ${column} TEXT NOT NULL DEFAULT 'unknown'`
          );
          availabilitySchemaChanged = true;
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }
      if (availabilitySchemaChanged) {
        // Existing incremental tokens will not resend unchanged free/declined
        // events, so rebuild both REST caches once with the new semantics.
        this.db
          .prepare("UPDATE google_calendars SET sync_token = NULL, sync_token_expires_at = NULL")
          .run();
        this.db
          .prepare("UPDATE microsoft_calendars SET sync_token = NULL, sync_token_expires_at = NULL")
          .run();
      }

      // One-time reset (user_version 4): older builds took a shared Google
      // calendar owner's RSVP as the connected user's; clear those cached
      // responses and force a full sync of those calendars.
      if (this.db.pragma("user_version", { simple: true }) < 4) {
        this.db.exec(`
          UPDATE calendar_events SET self_response_status = 'unknown'
          WHERE provider = 'google' AND NOT EXISTS (
            SELECT 1 FROM google_calendars c
            WHERE c.id = calendar_events.calendar_id
              AND (c.is_primary = 1 OR c.id = c.account_email)
          );
          UPDATE google_calendars SET sync_token = NULL, sync_token_expires_at = NULL
          WHERE is_primary = 0 AND (account_email IS NULL OR id != account_email);
        `);
        this.db.pragma("user_version = 4");
      }

      // One-time reset (user_version 5): the stored lookback widened to
      // CALENDAR_LOOKBACK_DAYS so notes can link recent past events, and REST
      // sync tokens pin the window they were created with. The full sync also
      // fills calendar_events.web_link.
      if (this.db.pragma("user_version", { simple: true }) < 5) {
        this.db.exec(`
          UPDATE google_calendars SET sync_token = NULL, sync_token_expires_at = NULL;
          UPDATE microsoft_calendars SET sync_token = NULL, sync_token_expires_at = NULL;
        `);
        this.db.pragma("user_version = 5");
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS apple_calendars (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          color TEXT,
          source_name TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN transcript TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN calendar_event_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      try {
        this.db.exec("ALTER TABLE calendar_events ADD COLUMN attendees TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.transaction(() => {
        const columns = this.db.pragma("table_info(calendar_events)");
        // Older caches discarded provider visibility flags. A full sync replaces
        // these provisional rows as soon as each provider can supply a roster.
        if (!columns.some((column) => column.name === "attendees_omitted")) {
          this.db.exec(`
            ALTER TABLE calendar_events ADD COLUMN attendees_omitted INTEGER NOT NULL DEFAULT 0;
            UPDATE calendar_events SET attendees_omitted = 1;
            UPDATE google_calendars SET sync_token = NULL, sync_token_expires_at = NULL;
            UPDATE microsoft_calendars SET sync_token = NULL, sync_token_expires_at = NULL;
          `);
        }
        // Apple previously discarded the host address when the user organized
        // the event. The next EventKit snapshot restores it.
        if (!columns.some((column) => column.name === "organizer_self")) {
          this.db.exec(`
            ALTER TABLE calendar_events ADD COLUMN organizer_self INTEGER NOT NULL DEFAULT 0;
            UPDATE calendar_events SET attendees_omitted = 1 WHERE provider = 'apple';
          `);
        }
      })();
      // The event's page in Google Calendar or Outlook on the web; Apple has
      // none. The user_version 5 full sync fills it for rows in the sync window.
      try {
        this.db.exec("ALTER TABLE calendar_events ADD COLUMN web_link TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN participants TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // Who spoke, as [{ personId, name }]. Names stay on the note so another
      // device can read them before people sync (#82). The invite stays in
      // participants.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN people_present TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN diarization_enabled INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN expected_speaker_count INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS contacts (
          email TEXT PRIMARY KEY,
          display_name TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // Every source (see contactSource) that has seen a contact, so a
      // disconnect only removes people no other source still has. Rows older
      // builds stored have none.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS contact_sources (
          email TEXT NOT NULL REFERENCES contacts(email) ON DELETE CASCADE,
          source TEXT NOT NULL,
          PRIMARY KEY (email, source)
        )
      `);
      // Pre-release builds kept a single source in contacts.source.
      if (this.db.pragma("table_info(contacts)").some((column) => column.name === "source")) {
        this.db.exec(
          "INSERT OR IGNORE INTO contact_sources (email, source) SELECT email, source FROM contacts WHERE source IS NOT NULL"
        );
        this.db.exec("UPDATE contacts SET source = NULL WHERE source IS NOT NULL");
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS speaker_profiles (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          display_name TEXT NOT NULL,
          email TEXT,
          embedding BLOB NOT NULL,
          embedding_version INTEGER,
          sample_count INTEGER DEFAULT 1,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS speaker_mappings (
          note_id INTEGER NOT NULL,
          speaker_id TEXT NOT NULL,
          profile_id INTEGER,
          display_name TEXT NOT NULL,
          PRIMARY KEY (note_id, speaker_id),
          FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE,
          FOREIGN KEY (profile_id) REFERENCES speaker_profiles(id) ON DELETE SET NULL
        )
      `);

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS note_speaker_embeddings (
          note_id INTEGER NOT NULL,
          speaker_id TEXT NOT NULL,
          embedding BLOB NOT NULL,
          embedding_version INTEGER,
          PRIMARY KEY (note_id, speaker_id),
          FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
        )
      `);

      // Device-local per-segment embeddings (#75). Not a sync entity. The
      // cluster id is an attribute; the key is the client UUID. start_ms and
      // end_ms are the embedding window on the capture timeline (ADR 0012):
      // anchor_ms is that timeline's epoch zero, and source is mic, system,
      // or upload. Soft-delete leaves the rows (matching ignores them).
      // Hard-purging the note tombstone deletes them.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS voice_evidence (
          id TEXT PRIMARY KEY,
          note_id INTEGER NOT NULL,
          session_id TEXT NOT NULL,
          start_ms INTEGER NOT NULL,
          end_ms INTEGER NOT NULL,
          cluster_id TEXT NOT NULL,
          embedding BLOB NOT NULL,
          embedding_version INTEGER NOT NULL,
          anchor_ms INTEGER,
          source TEXT NOT NULL DEFAULT 'upload',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
        )
      `);
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_voice_evidence_note_session ON voice_evidence(note_id, session_id)"
      );
      // CREATE TABLE IF NOT EXISTS does not add columns to a table this build
      // already created. The audio is gone after diarization, so those rows
      // gain the timeline columns instead of being dropped.
      try {
        this.db.exec("ALTER TABLE voice_evidence ADD COLUMN anchor_ms INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE voice_evidence ADD COLUMN source TEXT NOT NULL DEFAULT 'upload'");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // A cloud folder delete is optimistic until the API answers. Keep the
      // exact pre-delete row state in a durable journal so a permission denial
      // can revive the same folder, notes, speakers, and conversations even
      // after an app restart. Content stays in its owning tables; the journal
      // contains only identity and sync metadata.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS optimistic_folder_delete_rows (
          folder_id INTEGER NOT NULL,
          entity_type TEXT NOT NULL,
          entity_id INTEGER NOT NULL,
          original_sync_status TEXT,
          original_deleted_at TEXT,
          original_updated_at TEXT,
          PRIMARY KEY (folder_id, entity_type, entity_id)
        )
      `);
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_optimistic_folder_delete_entity ON optimistic_folder_delete_rows(entity_type, entity_id)"
      );

      // Sync columns for notes
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN client_note_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN sync_status TEXT DEFAULT 'pending'");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN is_shared INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN share_token TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Sync columns for folders
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN client_folder_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN cloud_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN sync_status TEXT DEFAULT 'pending'");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN updated_at DATETIME");
        this.db.exec("UPDATE folders SET updated_at = created_at WHERE updated_at IS NULL");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Sync columns for agent_conversations
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN client_conversation_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec(
          "ALTER TABLE agent_conversations ADD COLUMN sync_status TEXT DEFAULT 'pending'"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Set just before a create request is sent, so a create whose reply never
      // arrives still counts as one the server may hold. A create that failed
      // before this column existed counts too.
      let addedCreateAttempts = false;
      for (const table of ["notes", "agent_conversations"]) {
        try {
          this.db.exec(
            `ALTER TABLE ${table} ADD COLUMN cloud_create_attempted INTEGER NOT NULL DEFAULT 0`
          );
          addedCreateAttempts = true;
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }
      if (addedCreateAttempts) {
        this.db.exec(
          "UPDATE notes SET cloud_create_attempted = 1 WHERE cloud_id IS NULL AND sync_status = 'error'"
        );
        this._removeNeverSyncedTombstones();
      }

      // Sync columns for transcriptions
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN client_transcription_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN cloud_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN sync_status TEXT DEFAULT 'pending'");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Sync columns for custom_dictionary
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN client_dict_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN cloud_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec(
          "ALTER TABLE custom_dictionary ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN sync_status TEXT DEFAULT 'pending'");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN updated_at DATETIME");
        this.db.exec(
          "UPDATE custom_dictionary SET updated_at = created_at WHERE updated_at IS NULL"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // Set when the word was shared into a team list. The row stays live as
      // the sharer's own fallback, so sharing can never lose a word.
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN shared_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // 1 while a local set or clear of shared_at awaits its push. Only then
      // does the push send shared_at: another device may have set it meanwhile.
      try {
        this.db.exec(
          "ALTER TABLE custom_dictionary ADD COLUMN shared_at_dirty INTEGER NOT NULL DEFAULT 0"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // Marks a moved word retired with its shared copy so it can be restored.
      try {
        this.db.exec(
          "ALTER TABLE custom_dictionary ADD COLUMN fallback_retired INTEGER NOT NULL DEFAULT 0"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Workspace names, which only the renderer learns from the API, for the
      // note-file mirror's directories to keep working offline.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS workspace_names (
          workspace_id TEXT PRIMARY KEY,
          name TEXT NOT NULL
        )
      `);

      // Every file the note-file mirror wrote, with a hash of what it wrote, so it
      // only ever replaces or removes its own unchanged files. Kept per base path,
      // since the mirror's location can change.
      this.db.transaction(() => {
        const schema = this.db
          .prepare(
            "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'note_mirror_files'"
          )
          .pluck()
          .get();
        const migrate = schema && !schema.includes("'tutorial_asset'");
        const indexes = migrate
          ? this.db
              .prepare(
                "SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'note_mirror_files' AND sql IS NOT NULL"
              )
              .pluck()
              .all()
          : [];
        if (migrate) this.db.exec("ALTER TABLE note_mirror_files RENAME TO old_note_mirror_files");
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS note_mirror_files (
            base_path TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            owner_id INTEGER,
            kind TEXT NOT NULL CHECK (kind IN ('note', 'transcript', 'dir', 'tutorial_asset')),
            content_hash TEXT,
            PRIMARY KEY (base_path, rel_path)
          )
        `);
        if (migrate) {
          this.db.exec(`
            INSERT INTO note_mirror_files (base_path, rel_path, owner_id, kind, content_hash)
              SELECT base_path, rel_path, owner_id, kind, content_hash FROM old_note_mirror_files;
            DROP TABLE old_note_mirror_files;
          `);
          for (const index of indexes) this.db.exec(index);
        }
        this.db.exec(
          "CREATE INDEX IF NOT EXISTS idx_note_mirror_files_owner ON note_mirror_files(base_path, owner_id)"
        );
      })();

      // Local mirror of the workspaces' shared lists. A hides row means the
      // member hid that entry; a visible entry has no row.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS shared_dictionary_entries (
          cloud_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          space_id TEXT,
          word TEXT NOT NULL,
          added_by_user_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_shared_dictionary_entries_workspace
          ON shared_dictionary_entries(workspace_id);
        CREATE TABLE IF NOT EXISTS shared_dictionary_hides (
          entry_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_shared_dictionary_hides_workspace
          ON shared_dictionary_hides(workspace_id);
        CREATE TABLE IF NOT EXISTS shared_dictionary_meta (
          workspace_id TEXT PRIMARY KEY,
          scopes_json TEXT NOT NULL,
          contributors_json TEXT NOT NULL,
          paused INTEGER NOT NULL,
          synced_at TEXT NOT NULL
        );
      `);

      // Sync columns for skills (Cloud backup)
      for (const column of [
        "client_skill_id TEXT",
        "cloud_id TEXT",
        "sync_status TEXT DEFAULT 'pending'",
        "deleted_at TEXT",
        // The content hash the cloud last held, so a switch-only change sends no files.
        "synced_hash TEXT",
      ]) {
        try {
          this.db.exec(`ALTER TABLE skills ADD COLUMN ${column}`);
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }

      // Backfill client IDs for existing rows
      const syncTables = [
        { table: "notes", col: "client_note_id" },
        { table: "folders", col: "client_folder_id" },
        { table: "agent_conversations", col: "client_conversation_id" },
        { table: "transcriptions", col: "client_transcription_id" },
        { table: "custom_dictionary", col: "client_dict_id" },
        { table: "snippets", col: "client_snippet_id" },
        { table: "skills", col: "client_skill_id" },
      ];
      for (const { table, col } of syncTables) {
        const rows = this.db.prepare(`SELECT id FROM ${table} WHERE ${col} IS NULL`).all();
        const stmt = this.db.prepare(`UPDATE ${table} SET ${col} = ? WHERE id = ?`);
        for (const row of rows) {
          stmt.run(randomUUID(), row.id);
        }
      }

      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_notes_client_note_id ON notes(client_note_id)"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_client_folder_id ON folders(client_folder_id)"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_client_id ON agent_conversations(client_conversation_id)"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_transcriptions_client_id ON transcriptions(client_transcription_id)"
      );
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_transcriptions_cloud_id ON transcriptions(cloud_id)"
      );

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS analytics_events (
          event_id TEXT PRIMARY KEY,
          account_id TEXT,
          occurred_at TEXT NOT NULL,
          local_date TEXT NOT NULL,
          word_count INTEGER NOT NULL CHECK (word_count > 0),
          spoken_duration_ms INTEGER,
          mode TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          counter_version INTEGER NOT NULL DEFAULT 1,
          sync_status TEXT NOT NULL DEFAULT 'pending',
          deleted_at TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_analytics_events_account_date
          ON analytics_events(account_id, local_date);
        CREATE TABLE IF NOT EXISTS analytics_clear_requests (
          account_id TEXT PRIMARY KEY,
          cleared_through TEXT NOT NULL,
          synced INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS analytics_device_clear_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          cleared_through TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS analytics_account_clear_state (
          account_scope TEXT PRIMARY KEY,
          cleared_through TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS analytics_history_backfill_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          version INTEGER NOT NULL,
          scanned_through_transcription_id INTEGER NOT NULL DEFAULT 0
            CHECK (scanned_through_transcription_id >= 0)
        );
      `);
      // Repair databases created before analytics deletion tombstones were
      // introduced. SQLite has no ADD COLUMN IF NOT EXISTS syntax.
      try {
        this.db.exec("ALTER TABLE analytics_events ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this._initPersonalRowAccounts();
      this._mergePulledTranscriptionCopies();
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_dictionary_client_id ON custom_dictionary(client_dict_id)"
      );
      // Cloud batch-create matches responses by client_dict_id, so a row
      // without one can never be marked synced and re-uploads every pass. Rows
      // written straight to SQLite don't set it (#1295), so the schema does.
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS custom_dictionary_client_id_default
        AFTER INSERT ON custom_dictionary
        WHEN new.client_dict_id IS NULL
        BEGIN
          UPDATE custom_dictionary SET client_dict_id =
            lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
            substr(lower(hex(randomblob(2))), 2) || '-' ||
            substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) ||
            '-' || lower(hex(randomblob(6)))
          WHERE id = new.id;
        END
      `);
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_snippets_client_id ON snippets(client_snippet_id) WHERE client_snippet_id IS NOT NULL"
      );
      // An active trigger is unique per account, not per device: two accounts
      // on one machine may each keep their own "addr". The index keeps its
      // device-wide name so an older build's CREATE UNIQUE INDEX IF NOT EXISTS
      // finds it and skips, instead of failing to open the database.
      const triggerIndex = this.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_snippets_trigger_lower_active'"
        )
        .get();
      if (triggerIndex && !triggerIndex.sql.includes("account_id")) {
        this.db.exec("DROP INDEX idx_snippets_trigger_lower_active");
      }
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_snippets_trigger_lower_active ON snippets(COALESCE(account_id, ''), lower(trigger)) WHERE deleted_at IS NULL"
      );
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_snippets_pending_sync ON snippets(sync_status) WHERE sync_status = 'pending'"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_client_id ON skills(client_skill_id) WHERE client_skill_id IS NOT NULL"
      );
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_skills_pending_sync ON skills(sync_status) WHERE sync_status = 'pending'"
      );

      // A team space mirrors a cloud space. A private space has no cloud row
      // (its notes back up with their workspace as placement): there is one
      // per account and workspace (account_id and workspace_id, added below).
      // The private row with neither is the signed-out stand-in; an account's
      // row with no workspace holds its notes until its default workspace is
      // known.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS spaces (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          client_space_id TEXT,
          cloud_team_id   TEXT,
          workspace_id    TEXT,
          kind            TEXT NOT NULL DEFAULT 'team' CHECK (kind IN ('private','team')),
          name            TEXT NOT NULL,
          emoji           TEXT,
          sort_order      INTEGER NOT NULL DEFAULT 0,
          my_role         TEXT,
          member_count    INTEGER,
          sync_status     TEXT NOT NULL DEFAULT 'pending',
          deleted_at      TEXT,
          created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_client_space_id ON spaces(client_space_id)"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_cloud_team_id ON spaces(cloud_team_id) WHERE cloud_team_id IS NOT NULL"
      );

      // First-class spaces: a space mirrors a cloud space with one or more
      // assigned teams. cloud_team_id survives only so pre-spaces rows can be
      // adopted by upsertSpaceFromCloud (matched via the space's single
      // backfilled team).
      try {
        this.db.exec("ALTER TABLE spaces ADD COLUMN cloud_space_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        // JSON array of { id, name, my_role } mirrored from GET /api/me/spaces.
        this.db.exec("ALTER TABLE spaces ADD COLUMN teams TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        // Direct space_members grant ('admin' | 'member'), distinct from the
        // effective my_role: it decides whether the user can leave the space.
        this.db.exec("ALTER TABLE spaces ADD COLUMN my_direct_role TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        // JSON object of server-computed capabilities (edit_notes, manage_members,
        // manage_settings, leave) mirrored from GET /api/me/spaces; NULL from
        // an older API, so callers fall back to the role.
        this.db.exec("ALTER TABLE spaces ADD COLUMN capabilities TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_cloud_space_id ON spaces(cloud_space_id) WHERE cloud_space_id IS NOT NULL"
      );
      try {
        this.db.exec("ALTER TABLE spaces ADD COLUMN account_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_private_identity ON spaces(COALESCE(account_id, ''), COALESCE(workspace_id, '')) WHERE kind = 'private' AND deleted_at IS NULL"
      );
      try {
        // Marks the account's default private space once its default workspace
        // is bound, so it is found again after the account changes, before the
        // renderer names the workspace.
        this.db.exec("ALTER TABLE spaces ADD COLUMN is_default_private INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_private_default ON spaces(account_id) WHERE kind = 'private' AND is_default_private = 1 AND deleted_at IS NULL"
      );

      if (this._standInPrivateSpaceId() == null) {
        this.db
          .prepare(
            "INSERT INTO spaces (client_space_id, kind, name, sort_order, sync_status) VALUES (?, 'private', 'Personal', 0, 'synced')"
          )
          .run(randomUUID());
      }

      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN space_id INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN space_id INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Rebuild folders to drop the table-level UNIQUE(name); per-space name
      // uniqueness is enforced by idx_folders_space_legacy_name and
      // idx_folders_space_account_name below.
      // better-sqlite3 enables foreign_keys by default, so DROP TABLE folders
      // would fail while notes.folder_id rows reference it; the pragma is a
      // no-op inside a transaction, so toggle it around the rebuild.
      const foldersTable = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'folders'")
        .get();
      if (foldersTable?.sql.includes("UNIQUE")) {
        const foreignKeysWereOn = this.db.pragma("foreign_keys", { simple: true }) === 1;
        this.db.pragma("foreign_keys = OFF");
        try {
          this.db.transaction(() => {
            this.db.exec(`
            CREATE TABLE folders_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL,
              is_default INTEGER NOT NULL DEFAULT 0,
              sort_order INTEGER NOT NULL DEFAULT 0,
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
              updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
              client_folder_id TEXT,
              cloud_id TEXT,
              sync_status TEXT DEFAULT 'pending',
              deleted_at TEXT,
              space_id INTEGER
            )
          `);
            this.db.exec(`
            INSERT INTO folders_new (id, name, is_default, sort_order, created_at, updated_at,
              client_folder_id, cloud_id, sync_status, deleted_at, space_id)
            SELECT id, name, is_default, sort_order, created_at, updated_at,
              client_folder_id, cloud_id, sync_status, deleted_at, space_id
            FROM folders
          `);
            this.db.exec("DROP TABLE folders");
            this.db.exec("ALTER TABLE folders_new RENAME TO folders");
            this.db.exec(
              "CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_client_folder_id ON folders(client_folder_id)"
            );
          })();
        } finally {
          if (foreignKeysWereOn) this.db.pragma("foreign_keys = ON");
        }
      }
      const standInId = this._standInPrivateSpaceId();
      this.db.prepare("UPDATE folders SET space_id = ? WHERE space_id IS NULL").run(standInId);
      this.db.prepare("UPDATE notes SET space_id = ? WHERE space_id IS NULL").run(standInId);

      this.db.exec("CREATE INDEX IF NOT EXISTS idx_notes_folder_id ON notes(folder_id)");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_notes_updated_at ON notes(updated_at)");
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_notes_space_updated ON notes(space_id, updated_at)"
      );
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_folders_space_sort ON folders(space_id, sort_order)"
      );

      // Account attribution is intentionally nullable. Existing rows remain
      // device-owned legacy content; workspace rows are never attributed to a
      // personal account and therefore cannot be erased with that account.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN account_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN account_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // No FK cascade: a missing note row is deletion evidence while a stopped
      // draft still exists. Local package IDs never follow cloud client IDs.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS tutorial_publications (
          draft_id TEXT PRIMARY KEY, note_id INTEGER NOT NULL, owner_account_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_tutorial_publications_note ON tutorial_publications(note_id);
        CREATE TABLE IF NOT EXISTS tutorial_pending_erases (
          owner_account_id TEXT PRIMARY KEY NOT NULL, draft_ids TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS tutorial_claim_guest AFTER UPDATE OF account_id ON notes
        WHEN OLD.account_id IS NULL AND NEW.account_id IS NOT NULL
        BEGIN
          UPDATE tutorial_publications SET owner_account_id = NEW.account_id
            WHERE note_id = NEW.id AND owner_account_id IS NULL;
        END;
      `);
      if (
        !this.db
          .pragma("table_info(tutorial_publications)")
          .some((c) => c.name === "capture_warning")
      ) {
        // NULL identifies bindings created before warning receipts existed.
        // New bindings record 0 or 1; dismissal records 0 permanently.
        this.db.exec("ALTER TABLE tutorial_publications ADD COLUMN capture_warning INTEGER");
      }
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_tutorial_capture_warning ON tutorial_publications(owner_account_id) WHERE capture_warning = 1"
      );
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_notes_account_id ON notes(account_id)");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_notes_cloud_id ON notes(cloud_id)");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_folders_account_id ON folders(account_id)");
      // Builds before per-account folders kept names unique per space alone,
      // which fails once two accounts' default folders share a space; never
      // re-create it, or launch fails on such a database.
      this.db.exec("DROP INDEX IF EXISTS idx_folders_space_name");
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_space_legacy_name ON folders(space_id, name) WHERE deleted_at IS NULL AND account_id IS NULL"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_space_account_name ON folders(space_id, account_id, name) WHERE deleted_at IS NULL AND account_id IS NOT NULL"
      );

      // One-time split (user_version 6): each account's private notes leave
      // the shared private row for the account's own. A failure leaves the
      // database as it was and the next launch tries again; it must never keep
      // the notes database from opening. So every later user_version step must
      // also require version 6 (`>= 6 && < N`), never a bare `< N`: on a device
      // whose split failed it would set N and the split would never run again
      // (test/helpers/databaseUserVersionSteps.test.js).
      if (this.db.pragma("user_version", { simple: true }) < 6) {
        try {
          this._splitPrivateSpaceByAccount();
        } catch (error) {
          debugLogger.error(
            "Splitting the private space by account failed",
            { error: error.message },
            "database"
          );
        }
      }

      // Historical root chats predate note provenance. Keep their saved history
      // on this device once; newly created root chats remain backupable.
      this.db.transaction(() => {
        const columns = this.db.pragma("table_info(agent_conversations)");
        if (!columns.some((column) => column.name === "device_only")) {
          this.db.exec(
            "ALTER TABLE agent_conversations ADD COLUMN device_only INTEGER NOT NULL DEFAULT 0"
          );
          this.db.exec(`UPDATE agent_conversations SET device_only = 1
            WHERE note_id IS NULL AND space_id IS NULL AND folder_id IS NULL`);
        }
        this.db.exec(`UPDATE agent_conversations SET device_only = 1
          WHERE space_id IN (SELECT id FROM spaces WHERE kind = 'private')
            OR note_id IN (SELECT notes.id FROM notes JOIN spaces ON spaces.id = notes.space_id WHERE spaces.kind = 'private')
            OR folder_id IN (SELECT folders.id FROM folders JOIN spaces ON spaces.id = folders.space_id WHERE spaces.kind = 'private')`);
        // A move or deletion must not erase the provenance of an existing chat.
        this.db.exec(`
          CREATE TRIGGER IF NOT EXISTS private_conversation_after_insert
          AFTER INSERT ON agent_conversations
          WHEN EXISTS (SELECT 1 FROM spaces WHERE kind = 'private' AND
            (id = NEW.space_id OR id = (SELECT space_id FROM notes WHERE id = NEW.note_id)
              OR id = (SELECT space_id FROM folders WHERE id = NEW.folder_id)))
          BEGIN UPDATE agent_conversations SET device_only = 1 WHERE id = NEW.id; END;
          CREATE TRIGGER IF NOT EXISTS private_conversation_after_move
          AFTER UPDATE OF note_id, space_id, folder_id ON agent_conversations
          WHEN EXISTS (SELECT 1 FROM spaces WHERE kind = 'private' AND
            (id = NEW.space_id OR id = (SELECT space_id FROM notes WHERE id = NEW.note_id)
              OR id = (SELECT space_id FROM folders WHERE id = NEW.folder_id)))
          BEGIN UPDATE agent_conversations SET device_only = 1 WHERE id = NEW.id; END;
          CREATE TRIGGER IF NOT EXISTS private_note_conversations_after_move
          AFTER UPDATE OF space_id ON notes
          WHEN EXISTS (SELECT 1 FROM spaces WHERE id IN (OLD.space_id, NEW.space_id) AND kind = 'private')
          BEGIN UPDATE agent_conversations SET device_only = 1 WHERE note_id = NEW.id; END;
          CREATE TRIGGER IF NOT EXISTS private_note_conversations_before_delete
          BEFORE DELETE ON notes
          WHEN EXISTS (SELECT 1 FROM spaces WHERE id = OLD.space_id AND kind = 'private')
          BEGIN UPDATE agent_conversations SET device_only = 1 WHERE note_id = OLD.id; END;
        `);
      })();

      // A cloud space is workspace-owned, while visibility is account-specific.
      // Keep the many-to-many membership separate so signing out one local
      // account cannot delete or expose another account's workspace cache.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS space_accounts (
          space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
          account_id TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (space_id, account_id)
        )
      `);
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_space_accounts_account_id ON space_accounts(account_id)"
      );
      this._initDeviceAccounts();
      this._initWorkspaceScopes();
      this._initStandInOwnershipChecks();

      // Cloud-backed rows that just LEFT a team must keep pushing their scope
      // retraction (D6) even in the backup-off team-only pass, where the
      // pending queues otherwise filter on the row's CURRENT space kind.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN left_team INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN left_team INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // One level of subfolders: a subfolder's parent is always a top-level
      // folder in the same space.
      try {
        this.db.exec(
          "ALTER TABLE folders ADD COLUMN parent_folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_folder_id)");

      // Set on a note tombstone that holds text its cloud copy lacks (a
      // recording's transcript kept after the delete): a denied delete brings
      // it back pending, so that text is pushed rather than replaced by the
      // server's copy. Local only; never sent or pulled.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN restore_pending INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Last cloud editor (CloudNote.updated_by_user_id); only populated on
      // cloud pull — local edits don't set it. Resolved to a display name via
      // the team roster when rendering note authorship.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN updated_by_user_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Server updated_at this device last acked (push response or pull),
      // echoed verbatim as base_updated_at on the next PATCH so the server can
      // 409 a stale overwrite. Local edits never touch it; NULL means the note
      // predates the guard and pushes last-write-wins once.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN cloud_updated_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // The note's owner (CloudNote.user_id) — who created it, not who last
      // edited it (updated_by_user_id). Drives the client-side delete/scope
      // permission checks; NULL until a cloud pull or push response fills it.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN owner_user_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN created_by_user_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // A repair failure must never stop the app from launching: the rows
      // stay as they were, and the next launch tries again.
      try {
        if (this.db.pragma("user_version", { simple: true }) >= 6) {
          this._repairCloudBoundLegacyRows();
        }
      } catch (error) {
        debugLogger.error("Legacy row account repair failed", { error: error.message }, "database");
      }

      // Speaker-embedding schema version. Rows written before this column existed
      // predate the Kaldi/CMN fbank fix, so their embeddings live in an
      // incompatible space; leaving the column NULL marks them stale so matching
      // skips them until the speaker is re-enrolled (see EMBEDDING_VERSION).
      try {
        this.db.exec("ALTER TABLE speaker_profiles ADD COLUMN embedding_version INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE note_speaker_embeddings ADD COLUMN embedding_version INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      try {
        noteUndo.initializeNoteUndo(this.db);
        this.noteUndoReady = true;
      } catch (error) {
        // Undo is a convenience: it must never keep the notes database from
        // opening. Without it, assistant edits save as plain updates.
        debugLogger.error("Assistant note Undo unavailable", { error: error.message }, "database");
      }
      try {
        this.mergeDuplicateCloudNotes(this.mergedNotes);
      } catch (error) {
        debugLogger.error("Merging note copies failed", { error: error.message }, "database");
      }

      // Sync follows every existing migration; never skip a failed v6 split.
      const schemaVersion = this.db.pragma("user_version", { simple: true });
      if (schemaVersion === 6) {
        this.db.transaction(() => {
          require("./sync/localSchema").createSyncSchema(this);
          this.db.pragma("user_version = 7");
        })();
      }
      this._upgradeChatMessages();
      // After the chat-id upgrade so a database still on version 7 is not
      // bumped to 9 before those columns exist. The people step waits for the
      // v6 private split (`version >= 6 && version < 9`). The voice-ledger
      // step waits the same way (`version >= 6 && version < 10`) and does not
      // bump a database the people step has not finished.
      this._upgradePeopleIdentity();
      this._upgradeVoiceLedger();
      if (schemaVersion >= 7 && !hasPrivacy) require("./sync/localSchema").createSyncSchema(this);
      this.hasDefaultFolderKeys = this.db
        .pragma("table_info(folders)")
        .some((c) => c.name === "default_key");
      require("./sync/journal").setDefaultOrigin(this.db, "user");
      this.tutorialDatabaseReady = this.db.pragma("user_version", { simple: true }) >= 6;
      return true;
    } catch (error) {
      debugLogger.error("Database initialization failed", { error: error.message }, "database");
      throw error;
    }
  }

  saveTranscription(
    text,
    rawText = null,
    {
      status = "completed",
      errorMessage = null,
      errorCode = null,
      routeKind = null,
      clientTranscriptionId = randomUUID(),
      analyticsOccurredAt = null,
    } = {}
  ) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      // With an occurrence time this column carries when the dictation was
      // spoken rather than when the row was written -- earlier by the length
      // of the recording plus transcription. History reads it through
      // normalizeDbDate, which already branches on a trailing zone.
      // Keep the existing SQLite-friendly separator so mixed old/new rows
      // continue to sort chronologically, while the trailing Z marks this as
      // an exact client-captured instant for clear-state reconciliation.
      const occurredAt = toDbTimestamp(analyticsOccurredAt);
      const spokenUnder = this._accountSpokenUnder(analyticsOccurredAt);
      const stmt = this.db.prepare(
        `INSERT INTO transcriptions (
           text, raw_text, status, error_message, error_code, route_kind,
           client_transcription_id, timestamp, account_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?)`
      );
      const result = stmt.run(
        text,
        rawText,
        status,
        errorMessage,
        errorCode,
        routeKind,
        clientTranscriptionId,
        occurredAt,
        spokenUnder
      );
      // Spoken signed out, landing after a sign-in: the sign-in's claim has already run, and
      // set-active-account-scope doesn't run it again for the same account.
      if (spokenUnder === null && this.activeAccountId) this.claimSignedOutLocalRows();

      const fetchStmt = this.db.prepare("SELECT * FROM transcriptions WHERE id = ?");
      const transcription = fetchStmt.get(result.lastInsertRowid);

      return { id: result.lastInsertRowid, success: true, transcription };
    } catch (error) {
      debugLogger.error("Error saving transcription", { error: error.message }, "database");
      throw error;
    }
  }

  // Older builds matched a pulled dictation only by its client id, which the
  // cloud leaves blank for uploads and older clients, so every full pull stored
  // another copy and history counted each one. A copy goes only when nothing
  // tells it apart from the one kept: same cloud row, text and status, no audio,
  // live and synced, one account at most. It goes without a tombstone, since a
  // delete is pushed by cloud id and would take the dictation itself. The copy
  // kept is one with a live counter, the account's own first, so removing the
  // other copies' history counters leaves the dictation counted once here.
  // Those counters aren't tombstoned either: the cloud removes duplicate
  // counters itself and may have kept any copy's, so a pushed delete could
  // leave the dictation uncounted there. The kept copy takes the group's
  // earliest timestamp, since a copy pulled by an older build is dated to the
  // pull rather than to the dictation.
  _mergePulledTranscriptionCopies() {
    try {
      const groups = this.db
        .prepare(
          `SELECT cloud_id FROM transcriptions
           WHERE cloud_id IS NOT NULL
           GROUP BY cloud_id
           HAVING COUNT(*) > 1
             AND COUNT(DISTINCT account_id) <= 1
             AND COUNT(DISTINCT text) = 1
             AND COUNT(DISTINCT COALESCE(raw_text, '')) = 1
             AND COUNT(DISTINCT status) = 1
             AND MAX(has_audio) = 0
             AND COUNT(deleted_at) = 0
             AND SUM(sync_status IS NOT 'synced') = 0`
        )
        .all();
      if (groups.length === 0) return;

      const copiesKeptFirst = this.db.prepare(
        `SELECT transcription.id, transcription.timestamp,
                TRIM(transcription.client_transcription_id) AS event_id
         FROM transcriptions transcription
         WHERE transcription.cloud_id = ?
         ORDER BY NOT EXISTS (
                    SELECT 1 FROM analytics_events event
                    WHERE event.event_id = TRIM(transcription.client_transcription_id)
                      AND event.deleted_at IS NULL
                  ),
                  transcription.account_id IS NULL,
                  transcription.id`
      );
      const deleteCopy = this.db.prepare("DELETE FROM transcriptions WHERE id = ?");
      const redate = this.db.prepare("UPDATE transcriptions SET timestamp = ? WHERE id = ?");
      const deleteHistoryCounter = this.db.prepare(
        `DELETE FROM analytics_events
         WHERE event_id = ? AND counter_version = ? AND deleted_at IS NULL`
      );
      const removed = this.db.transaction(() => {
        let count = 0;
        for (const { cloud_id: cloudId } of groups) {
          const [kept, ...extra] = copiesKeptFirst.all(cloudId);
          let earliest = kept.timestamp;
          for (const copy of extra) {
            deleteCopy.run(copy.id);
            deleteHistoryCounter.run(copy.event_id, ANALYTICS_HISTORICAL_COUNTER_VERSION);
            if (copy.timestamp < earliest) earliest = copy.timestamp;
          }
          if (earliest !== kept.timestamp) redate.run(earliest, kept.id);
          count += extra.length;
        }
        return count;
      })();
      debugLogger.info(
        "Merged pulled transcription copies",
        { dictations: groups.length, removed },
        "database"
      );
    } catch (error) {
      debugLogger.error(
        "Error merging pulled transcription copies",
        { error: error.message },
        "database"
      );
    }
  }

  _ensureAnalyticsHistoryBackfillState(version) {
    this.db
      .prepare(
        `INSERT INTO analytics_history_backfill_state (
           id, version, scanned_through_transcription_id
         ) VALUES (1, ?, 0)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           scanned_through_transcription_id = 0
         WHERE analytics_history_backfill_state.version <> excluded.version`
      )
      .run(version);
    return this.db
      .prepare(
        `SELECT version, scanned_through_transcription_id
         FROM analytics_history_backfill_state WHERE id = 1`
      )
      .get();
  }

  getAnalyticsHistoryBackfillState(version = ANALYTICS_HISTORY_BACKFILL_VERSION) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const safeVersion = Math.max(1, Math.trunc(Number(version)) || 1);
      return this.db.transaction(() => {
        const state = this._ensureAnalyticsHistoryBackfillState(safeVersion);
        const target = this.db
          .prepare("SELECT COALESCE(MAX(id), 0) AS id FROM transcriptions")
          .get();
        return {
          version: safeVersion,
          scannedThroughId: Number(state.scanned_through_transcription_id),
          targetId: Number(target.id),
        };
      })();
    } catch (error) {
      debugLogger.error(
        "Error reading analytics history backfill state",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  _invalidateAnalyticsHistoryFromTranscription(id) {
    const resumeBeforeId = Math.max(0, Math.trunc(Number(id)) - 1);
    this.db
      .prepare(
        `INSERT INTO analytics_history_backfill_state (
           id, version, scanned_through_transcription_id
         ) VALUES (1, ?, 0)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           scanned_through_transcription_id = CASE
             WHEN analytics_history_backfill_state.version = excluded.version
             THEN MIN(
               analytics_history_backfill_state.scanned_through_transcription_id,
               ?
             )
             ELSE 0
           END`
      )
      .run(ANALYTICS_HISTORY_BACKFILL_VERSION, resumeBeforeId);
  }

  backfillAnalyticsHistoryBatch({
    afterId = 0,
    throughId = null,
    checkpointVersion = null,
    limit = 250,
  } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const safeLimit = Math.max(1, Math.min(Math.trunc(Number(limit)) || 250, 1_000));
      const safeAfterId = Math.max(0, Math.trunc(Number(afterId)) || 0);
      const safeThroughId =
        throughId === null || throughId === undefined
          ? null
          : Math.max(0, Math.trunc(Number(throughId)) || 0);
      const safeCheckpointVersion =
        checkpointVersion === null || checkpointVersion === undefined
          ? null
          : Math.max(1, Math.trunc(Number(checkpointVersion)) || 1);

      return this.db.transaction(() => {
        const checkpoint =
          safeCheckpointVersion === null
            ? null
            : this._ensureAnalyticsHistoryBackfillState(safeCheckpointVersion);
        const effectiveAfterId = checkpoint
          ? Number(checkpoint.scanned_through_transcription_id)
          : safeAfterId;
        if (safeThroughId !== null && effectiveAfterId >= safeThroughId) {
          return {
            complete: true,
            nextCursor: effectiveAfterId,
            scanned: 0,
            inserted: 0,
            skipped: 0,
          };
        }

        // The latest Clear history covering the row: the account's own, or the
        // device-wide one older builds recorded.
        const clearedThroughSql = `NULLIF(MAX(
          COALESCE(device_clear.cleared_through, ''),
          COALESCE(account_clear.cleared_through, '')
        ), '')`;
        // Legacy SQLite timestamps are completion times without an offset. Once
        // the user has cleared Insights, only a client-captured occurrence time
        // can prove that a historical row happened afterward, so an ambiguous
        // legacy row stays out rather than reviving a cleared counter. That is
        // the eligibility rule below; the boundary on the instant actually
        // written is enforced in the loop, where the chosen value is known.
        const rows = this.db
          .prepare(
            `SELECT transcription.id, transcription.client_transcription_id,
                    transcription.text, transcription.raw_text, transcription.timestamp,
                    transcription.created_at, transcription.account_id,
                    audio_duration_ms, provider, model,
                    ${clearedThroughSql} AS cleared_through
             FROM transcriptions transcription
             LEFT JOIN analytics_device_clear_state device_clear ON device_clear.id = 1
             LEFT JOIN analytics_account_clear_state account_clear
               ON account_clear.account_scope = COALESCE(transcription.account_id, '')
             WHERE transcription.id > ?
               AND (? IS NULL OR transcription.id <= ?)
               AND transcription.deleted_at IS NULL
               AND transcription.status = 'completed'
               AND TRIM(COALESCE(NULLIF(TRIM(transcription.raw_text), ''), transcription.text, '')) != ''
               AND NOT EXISTS (
                 SELECT 1 FROM analytics_events event
                 WHERE event.event_id = TRIM(transcription.client_transcription_id)
               )
               AND (
                 ${clearedThroughSql} IS NULL
                 OR (
                   (TRIM(transcription.timestamp) LIKE '%Z'
                    OR SUBSTR(TRIM(transcription.timestamp), -6, 1) IN ('+', '-'))
                   AND JULIANDAY(transcription.timestamp) > JULIANDAY(${clearedThroughSql})
                 )
               )
             ORDER BY transcription.id ASC
             LIMIT ?`
          )
          .all(effectiveAfterId, safeThroughId, safeThroughId, safeLimit);

        let inserted = 0;
        let skipped = 0;
        const insert = this.db.prepare(
          `INSERT INTO analytics_events (
             event_id, account_id, occurred_at, local_date, word_count,
             spoken_duration_ms, mode, provider, model, counter_version, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, DATETIME(?))
           ON CONFLICT(event_id) DO NOTHING`
        );
        const assignClientId = this.db.prepare(
          `UPDATE transcriptions SET client_transcription_id = ?
           WHERE id = ? AND (client_transcription_id IS NULL OR TRIM(client_transcription_id) = '')`
        );

        for (const row of rows) {
          const sourceText = row.raw_text?.trim() ? row.raw_text : row.text;
          const wordCount = countSpokenWords(sourceText);
          if (wordCount === 0) {
            skipped += 1;
            continue;
          }

          const createdAt = parseDbTimestamp(row.created_at);
          // A naive timestamp can be a sync artifact rather than an occurrence
          // time, so it is never the answer: created_at carries the cloud row's
          // own instant, while timestamp defaulted to the moment of the pull.
          const occurredAt =
            (hasExplicitTimeZone(row.timestamp) ? parseDbTimestamp(row.timestamp) : null) ??
            createdAt;
          // Guessing a date would put an old dictation on today, inflating
          // today's counters and manufacturing a current streak out of a row
          // whose age we could not read. It stays out instead.
          if (!occurredAt) {
            skipped += 1;
            continue;
          }
          // Not a restatement of the query's clear filter: that one decides
          // eligibility from transcription.timestamp, while this guards the
          // instant actually chosen, which may be created_at. It also catches
          // what the SQL shape test cannot -- a bare YYYY-MM-DD reads as zoned
          // there, its day hyphen sitting six characters from the end.
          if (row.cleared_through && occurredAt.getTime() <= Date.parse(row.cleared_through)) {
            skipped += 1;
            continue;
          }

          const eventId = row.client_transcription_id?.trim() || randomUUID();
          if (!row.client_transcription_id?.trim()) assignClientId.run(eventId, row.id);
          // A counter belongs to whoever dictated it: a claim must never hand
          // another account's history to the one signed in.
          const result = insert.run(
            eventId,
            row.account_id ?? null,
            occurredAt.toISOString(),
            localDateKey(occurredAt),
            wordCount,
            Number(row.audio_duration_ms) > 0 ? Number(row.audio_duration_ms) : null,
            inferHistoricalAnalyticsMode(row.provider),
            row.provider || null,
            row.model || null,
            ANALYTICS_HISTORICAL_COUNTER_VERSION,
            (createdAt ?? occurredAt).toISOString()
          );
          if (result.changes > 0) inserted += 1;
          else skipped += 1;
        }

        const complete = rows.length < safeLimit;
        const lastCandidateId =
          rows.length > 0 ? Number(rows[rows.length - 1].id) : effectiveAfterId;
        const nextCursor = complete && safeThroughId !== null ? safeThroughId : lastCandidateId;
        if (checkpoint) {
          this.db
            .prepare(
              `UPDATE analytics_history_backfill_state
               SET scanned_through_transcription_id = ?
               WHERE id = 1 AND version = ?`
            )
            .run(nextCursor, safeCheckpointVersion);
        }

        return {
          complete,
          nextCursor,
          scanned: rows.length,
          inserted,
          skipped,
        };
      })();
    } catch (error) {
      debugLogger.error(
        "Error backfilling analytics history",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  recordAnalyticsEvent({
    eventId,
    wordCount,
    occurredAt,
    localDate,
    spokenDurationMs = null,
    mode = "unknown",
    provider = null,
    model = null,
  }) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (wordCount === 0) return { success: true, ignored: true };
      // A recording in flight when any account cleared its history stays
      // cleared, even if the account changes before this late write lands.
      const cleared = this.db
        .prepare(
          `SELECT 1 FROM (
             SELECT cleared_through FROM analytics_device_clear_state
             UNION ALL
             SELECT cleared_through FROM analytics_account_clear_state
           ) WHERE ? <= cleared_through`
        )
        .get(occurredAt);
      if (cleared) return { success: true, ignored: true };
      this.db
        .prepare(
          `INSERT INTO analytics_events (
             event_id, account_id, occurred_at, local_date, word_count,
             spoken_duration_ms, mode, provider, model, counter_version
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(event_id) DO UPDATE SET
             account_id = COALESCE(analytics_events.account_id, excluded.account_id),
             occurred_at = excluded.occurred_at,
             local_date = excluded.local_date,
             word_count = excluded.word_count,
             spoken_duration_ms = COALESCE(
               excluded.spoken_duration_ms,
               analytics_events.spoken_duration_ms
             ),
             mode = excluded.mode,
             provider = COALESCE(excluded.provider, analytics_events.provider),
             model = COALESCE(excluded.model, analytics_events.model),
             counter_version = excluded.counter_version,
             sync_status = 'pending'
           WHERE analytics_events.deleted_at IS NULL`
        )
        .run(
          eventId,
          this._accountSpokenUnder(occurredAt),
          occurredAt,
          localDate,
          wordCount,
          Number(spokenDurationMs) > 0 ? Number(spokenDurationMs) : null,
          mode,
          provider,
          model,
          ANALYTICS_COUNTER_VERSION
        );
      return { success: true, eventId };
    } catch (error) {
      debugLogger.error("Error recording analytics event", { error: error.message }, "database");
      throw error;
    }
  }

  getAnalyticsSummary() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // Grouped in SQL so the row count is bounded by distinct days rather than
      // by dictations; summarizeAnalyticsDays still owns every derived figure.
      // Whatever the history above it can show: the active account's and
      // unattributed counters, and signed out only the unattributed ones.
      const accountFilter = this.activeAccountId
        ? "AND (account_id IS NULL OR account_id = ?)"
        : "AND account_id IS NULL";
      const days = this.db
        .prepare(
          `SELECT local_date AS date,
                  SUM(word_count) AS words,
                  COUNT(*) AS dictations,
                  SUM(CASE WHEN spoken_duration_ms > 0 THEN spoken_duration_ms ELSE 0 END)
                    AS spokenDurationMs,
                  SUM(CASE WHEN spoken_duration_ms > 0 THEN word_count ELSE 0 END)
                    AS coveredWords
           FROM analytics_events
           WHERE deleted_at IS NULL ${accountFilter}
           GROUP BY local_date`
        )
        .all(...(this.activeAccountId ? [this.activeAccountId] : []));
      return summarizeAnalyticsDays(days);
    } catch (error) {
      debugLogger.error("Error reading analytics summary", { error: error.message }, "database");
      throw error;
    }
  }

  getTranscriptions(limit = 50, { includeDiscarded = false } = {}) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const statusFilter = includeDiscarded ? "" : " AND status != 'discarded'";
      const scope = this._ownedRowScope("transcriptions");
      const stmt = this.db.prepare(
        `SELECT * FROM transcriptions WHERE deleted_at IS NULL${statusFilter} AND ${scope.sql} ORDER BY timestamp DESC LIMIT ?`
      );
      const transcriptions = stmt.all(...scope.params, limit);
      return transcriptions;
    } catch (error) {
      debugLogger.error("Error getting transcriptions", { error: error.message }, "database");
      throw error;
    }
  }

  clearTranscriptions() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      // Clear history clears the active account's history. Another account's
      // rows, and the cloud copies only its token can delete, stay.
      const scope = this._ownedRowScope("transcriptions");
      const clearedIds = this.db.prepare(
        `SELECT id FROM transcriptions WHERE deleted_at IS NULL AND ${scope.sql}`
      );
      // A tombstone is the clearing account's to push. Its token can only delete
      // its own cloud's copy, so a legacy row's copy in another account's stays.
      const tombstone = this.db.prepare(
        `UPDATE transcriptions SET deleted_at = datetime('now'), sync_status = 'pending', account_id = COALESCE(account_id, ?) WHERE cloud_id IS NOT NULL AND deleted_at IS NULL AND ${scope.sql}`
      );
      const hardDelete = this.db.prepare(
        `DELETE FROM transcriptions WHERE cloud_id IS NULL AND ${scope.sql}`
      );
      // One rule decides every row: a counter the cloud never received is
      // erased outright, and only a counter it did receive leaves a tombstone
      // behind for the delete pusher.
      //
      // It matters in both directions. Tombstoning a row that was never
      // uploaded sent its event id to the server on the next pass — for an
      // account that never turned Insights sync on, that was the only
      // analytics traffic it ever produced, and the server stores a row per id
      // it is asked to delete. Hard-deleting a row that *was* uploaded stranded
      // it in the cloud with nothing left on the device to erase it, which is
      // what signing out before clearing used to do.
      //
      // Like the history itself, only the active account's counters (and
      // unattributed ones) are cleared; another account's stay with its history.
      const hardDeleteLocalAnalytics = this.db.prepare(
        `DELETE FROM analytics_events
         WHERE account_id IS NULL
            OR (account_id = ? AND sync_status <> 'synced' AND deleted_at IS NULL)`
      );
      const tombstoneSyncedAnalytics = this.db.prepare(
        `UPDATE analytics_events
         SET deleted_at = ?, sync_status = 'pending'
         WHERE account_id = ? AND sync_status = 'synced' AND deleted_at IS NULL`
      );
      const countSyncedAnalytics = this.db.prepare(
        "SELECT COUNT(*) AS count FROM analytics_events WHERE account_id = ? AND sync_status = 'synced'"
      );
      const queueAnalyticsClear = this.db.prepare(
        `INSERT INTO analytics_clear_requests (account_id, cleared_through, synced)
         VALUES (?, ?, 0)
         ON CONFLICT(account_id) DO UPDATE SET
           cleared_through = MAX(analytics_clear_requests.cleared_through, excluded.cleared_through),
           synced = 0`
      );
      // The cutoff keeps the history backfill from rebuilding cleared counters.
      // Unattributed rows were cleared too, so they get one of their own.
      const updateClearState = this.db.prepare(
        `INSERT INTO analytics_account_clear_state (account_scope, cleared_through)
         VALUES (?, ?)
         ON CONFLICT(account_scope) DO UPDATE SET
           cleared_through = MAX(analytics_account_clear_state.cleared_through, excluded.cleared_through)`
      );
      const clearedThrough = new Date().toISOString();
      const clearAll = this.db.transaction(() => {
        const ids = clearedIds.all(...scope.params).map((row) => row.id);
        const cleared =
          tombstone.run(this.activeAccountId, ...scope.params).changes +
          hardDelete.run(...scope.params).changes;
        updateClearState.run("", clearedThrough);
        if (this.activeAccountId) updateClearState.run(this.activeAccountId, clearedThrough);
        // The account-wide cutoff is what erases rows this device no longer
        // has — another device's uploads. It is only meaningful once this
        // account has actually put something in the cloud; queueing it for an
        // account that never synced would be a bare request to the analytics
        // API from a user who never opted in.
        const hasSyncedRows =
          this.activeAccountId && countSyncedAnalytics.get(this.activeAccountId).count > 0;
        tombstoneSyncedAnalytics.run(clearedThrough, this.activeAccountId);
        hardDeleteLocalAnalytics.run(this.activeAccountId);
        if (hasSyncedRows) {
          queueAnalyticsClear.run(this.activeAccountId, clearedThrough);
        }
        return { cleared, ids };
      });
      return { ...clearAll(), success: true };
    } catch (error) {
      debugLogger.error("Error clearing transcriptions", { error: error.message }, "database");
      throw error;
    }
  }

  /** Purges transcriptions and their Insights counters older than the retention window.
   *  Returns the affected transcription ids so callers can drop the matching audio files.
   *  Runs even with no expired transcriptions: counters outlive tombstoned rows. */
  deleteTranscriptionsExpiredBefore(retentionDays) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      // Resolve the cutoff once so the ids we report are exactly the rows we purge.
      const cutoff = this.db
        .prepare("SELECT datetime('now', ?) AS cutoff")
        .get(`-${retentionDays} days`).cutoff;
      // As with Clear history: another account's rows wait for that account.
      const scope = this._ownedRowScope("transcriptions");
      const expired = this.db
        .prepare(
          `SELECT id FROM transcriptions WHERE deleted_at IS NULL AND created_at < ? AND ${scope.sql}`
        )
        .all(cutoff, ...scope.params)
        .map((row) => row.id);

      const tombstone = this.db.prepare(
        `UPDATE transcriptions SET deleted_at = datetime('now'), sync_status = 'pending', account_id = COALESCE(account_id, ?) WHERE cloud_id IS NOT NULL AND deleted_at IS NULL AND created_at < ? AND ${scope.sql}`
      );
      const hardDelete = this.db.prepare(
        `DELETE FROM transcriptions WHERE cloud_id IS NULL AND created_at < ? AND ${scope.sql}`
      );
      // Counters follow the transcripts they describe, on the same cutoff and
      // in the same transaction. Matched on created_at, never occurred_at:
      // created_at uses the same SQLite timestamp format as the cutoff.
      //
      // Same rule as clearTranscriptions: only a row the cloud actually holds
      // leaves a tombstone. Attribution alone is not enough — every dictation
      // made while signed in carries an account_id whether or not Insights
      // sync was ever turned on, so tombstoning on that basis shipped the event
      // ids of a user who never opted in.
      const tombstoneSyncedAnalytics = this.db.prepare(
        `UPDATE analytics_events
         SET deleted_at = datetime('now'), sync_status = 'pending'
         WHERE sync_status = 'synced' AND deleted_at IS NULL AND created_at < ? AND account_id = ?`
      );
      const purgeUnsyncedAnalytics = this.db.prepare(
        `DELETE FROM analytics_events
         WHERE (account_id IS NULL OR (account_id = ? AND sync_status <> 'synced'))
           AND deleted_at IS NULL AND created_at < ?`
      );
      let analyticsPurged = 0;
      this.db.transaction(() => {
        tombstone.run(this.activeAccountId, cutoff, ...scope.params);
        hardDelete.run(cutoff, ...scope.params);
        analyticsPurged =
          tombstoneSyncedAnalytics.run(cutoff, this.activeAccountId).changes +
          purgeUnsyncedAnalytics.run(this.activeAccountId, cutoff).changes;
      })();
      return { ids: expired, analyticsPurged };
    } catch (error) {
      debugLogger.error(
        "Error purging expired transcriptions",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  deleteTranscription(id) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const scope = this._ownedRowScope("transcriptions");
      const row = this.db
        .prepare(`SELECT cloud_id, deleted_at FROM transcriptions WHERE id = ? AND ${scope.sql}`)
        .get(id, ...scope.params);
      if (!row || row.deleted_at) return { success: false, id };
      // As with Clear history, the tombstone is the deleter's to push.
      const result = row.cloud_id
        ? this.db
            .prepare(
              "UPDATE transcriptions SET deleted_at = datetime('now'), sync_status = 'pending', account_id = COALESCE(account_id, ?) WHERE id = ? AND deleted_at IS NULL"
            )
            .run(this.activeAccountId, id)
        : this.db.prepare("DELETE FROM transcriptions WHERE id = ?").run(id);
      return { success: result.changes > 0, id };
    } catch (error) {
      debugLogger.error("Error deleting transcription", { error: error.message }, "database");
      throw error;
    }
  }

  updateTranscriptionAudio(id, { hasAudio, audioDurationMs, provider, model }) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        "UPDATE transcriptions SET has_audio = ?, audio_duration_ms = ?, provider = ?, model = ? WHERE id = ?"
      );
      stmt.run(hasAudio, audioDurationMs, provider, model, id);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error updating transcription audio", { error: error.message }, "database");
      throw error;
    }
  }

  updateTranscriptionText(id, text, rawText) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare("UPDATE transcriptions SET text = ?, raw_text = ? WHERE id = ?");
      this.db.transaction(() => {
        const existing = this.db
          .prepare("SELECT text, raw_text FROM transcriptions WHERE id = ?")
          .get(id);
        if (existing && (existing.text !== text || existing.raw_text !== rawText)) {
          this._invalidateAnalyticsHistoryFromTranscription(id);
        }
        stmt.run(text, rawText, id);
      })();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error updating transcription text", { error: error.message }, "database");
      throw error;
    }
  }

  updateTranscriptionStatus(id, status, errorMessage = null, errorCode = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        "UPDATE transcriptions SET status = ?, error_message = ?, error_code = ? WHERE id = ?"
      );
      this.db.transaction(() => {
        const existing = this.db.prepare("SELECT status FROM transcriptions WHERE id = ?").get(id);
        if (existing && existing.status !== status && status === "completed") {
          this._invalidateAnalyticsHistoryFromTranscription(id);
        }
        stmt.run(status, errorMessage, errorCode, id);
      })();
      return { success: true };
    } catch (error) {
      debugLogger.error(
        "Error updating transcription status",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  getTranscriptionById(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._ownedRowScope("transcriptions");
      const stmt = this.db.prepare(`SELECT * FROM transcriptions WHERE id = ? AND ${scope.sql}`);
      return stmt.get(id, ...scope.params) || null;
    } catch (error) {
      debugLogger.error("Error getting transcription by id", { error: error.message }, "database");
      throw error;
    }
  }

  // Recordings are named by transcription id: these belong to someone else.
  getOtherAccountTranscriptionIds() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db
        .prepare(
          "SELECT id FROM transcriptions WHERE account_id IS NOT NULL AND account_id IS NOT ?"
        )
        .all(this._visibleAccountId())
        .map((row) => row.id);
    } catch (error) {
      debugLogger.error(
        "Error getting other accounts' transcription ids",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  getTranscriptionIdsWithAudio() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._ownedRowScope("transcriptions");
      return this.db
        .prepare(`SELECT id FROM transcriptions WHERE has_audio = 1 AND ${scope.sql}`)
        .all(...scope.params)
        .map((row) => row.id);
    } catch (error) {
      debugLogger.error(
        "Error getting transcription ids with audio",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  clearAudioFlags(ids) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!ids || ids.length === 0) return { success: true };
      const transaction = this.db.transaction((idList) => {
        const stmt = this.db.prepare("UPDATE transcriptions SET has_audio = 0 WHERE id = ?");
        for (const id of idList) {
          stmt.run(id);
        }
      });
      transaction(ids);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error clearing audio flags", { error: error.message }, "database");
      throw error;
    }
  }

  getDictionary() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const scope = this._ownedRowScope("custom_dictionary");
      const rows = this.db
        .prepare(
          `SELECT word FROM custom_dictionary WHERE deleted_at IS NULL AND ${scope.sql} ORDER BY id ASC`
        )
        .all(...scope.params);
      return rows.map((row) => row.word);
    } catch (error) {
      debugLogger.error("Error getting dictionary", { error: error.message }, "database");
      throw error;
    }
  }

  // Every dictionary mutation rule lives here once, so the whole-list and
  // delta write paths cannot drift apart.
  _dictionaryWriteStatements() {
    return {
      // The tombstone of an unattributed word is the deleter's to push, as
      // with Clear history: another account's token would delete its own copy.
      tombstone: this.db.prepare(
        "UPDATE custom_dictionary SET deleted_at = datetime('now'), updated_at = datetime('now'), sync_status = 'pending', account_id = COALESCE(account_id, ?) WHERE id = ? AND deleted_at IS NULL"
      ),
      restore: this.db.prepare(
        "UPDATE custom_dictionary SET deleted_at = NULL, shared_at = NULL, shared_at_dirty = 1, fallback_retired = 0, source = CASE WHEN source = 'learned' AND ? = 'manual' THEN 'manual' ELSE source END, word = ?, updated_at = datetime('now'), sync_status = 'pending' WHERE id = ?"
      ),
      // Pending and dirty, so the next push tells the server the word is
      // personal again.
      clearShared: this.db.prepare(
        "UPDATE custom_dictionary SET shared_at = NULL, shared_at_dirty = 1, updated_at = datetime('now'), sync_status = 'pending' WHERE id = ? AND shared_at IS NOT NULL"
      ),
      promoteSource: this.db.prepare(
        "UPDATE custom_dictionary SET word = ?, source = 'manual', updated_at = datetime('now'), sync_status = 'pending' WHERE id = ? AND source = 'learned'"
      ),
      // Guarded on word != ? so an unchanged row keeps its sync_status.
      updateWord: this.db.prepare(
        "UPDATE custom_dictionary SET word = ?, updated_at = datetime('now'), sync_status = 'pending' WHERE id = ? AND word != ?"
      ),
      // INSERT OR IGNORE in case a legacy case-variant row collides on the
      // case-sensitive per-account UNIQUE(word) that the lowercase lookup
      // didn't catch.
      insert: this.db.prepare(
        "INSERT OR IGNORE INTO custom_dictionary (word, source, client_dict_id, sync_status, updated_at, account_id) VALUES (?, ?, ?, 'pending', datetime('now'), ?)"
      ),
    };
  }

  // Dedupe by folded key, keeping the first occurrence's casing, so no caller
  // can present two spellings of the same word to a write loop.
  _normalizeDictionaryWords(words) {
    const byLower = new Map();
    for (const raw of Array.isArray(words) ? words : []) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const lower = foldKey(trimmed);
      if (!byLower.has(lower)) byLower.set(lower, trimmed);
    }
    return byLower;
  }

  _dictionaryRows() {
    const scope = this._ownedRowScope("custom_dictionary");
    const rows = this.db
      .prepare(
        `SELECT id, word, source, deleted_at, shared_at, cloud_id, account_id FROM custom_dictionary WHERE ${scope.sql}`
      )
      .all(...scope.params);
    return { rows, byLower: rowsByFoldedKey(rows, "word") };
  }

  // Returns true when the word became present, so callers can report how many
  // words they actually added rather than how many they asked for.
  // `isReAdd` marks an explicit add, which takes a shared word back into
  // Personal. A whole-list write that merely keeps the word isn't one, or
  // every settings write would undo every share.
  _upsertDictionaryWord(stmts, word, existing, source, { isReAdd = false } = {}) {
    if (!existing) {
      return stmts.insert.run(word, source, randomUUID(), this.activeAccountId).changes > 0;
    }
    if (existing.deleted_at) {
      stmts.restore.run(source, word, existing.id);
      return true;
    }
    if (source === "manual" && existing.source === "learned") {
      stmts.promoteSource.run(word, existing.id);
    } else {
      stmts.updateWord.run(word, existing.id, word);
    }
    if (isReAdd && existing.shared_at) stmts.clearShared.run(existing.id);
    return false;
  }

  // Hard-delete when the row never reached the cloud, else tombstone so the
  // next push tells the server about the deletion.
  _deleteDictionaryRow(stmts, existing) {
    if (!existing || existing.deleted_at) return false;
    if (existing.cloud_id) {
      this._dropHiddenDuplicates("custom_dictionary", existing.word);
      stmts.tombstone.run(this.activeAccountId, existing.id);
    } else {
      this._hardDeleteKeyedRow("custom_dictionary", existing.id, existing);
    }
    return true;
  }

  // Add and/or remove specific words, leaving every other row untouched.
  // Prefer this over setDictionary, which deletes whatever the caller omitted
  // and so lets a stale snapshot destroy the rest (#1295).
  // `source` tags additions ('manual' for user-typed, 'learned' for auto-learn).
  applyDictionaryChanges({ add = [], remove = [] } = {}, source = "manual") {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const additions = this._normalizeDictionaryWords(add);
      const removals = this._normalizeDictionaryWords(remove);
      // A word on both sides is a rename to itself; adding wins.
      for (const lower of additions.keys()) removals.delete(lower);
      if (additions.size === 0 && removals.size === 0) {
        return { success: true, added: 0, removed: 0 };
      }

      const { byLower } = this._dictionaryRows();
      const stmts = this._dictionaryWriteStatements();
      let added = 0;
      let removed = 0;

      this.db.transaction(() => {
        for (const lower of removals.keys()) {
          if (this._deleteDictionaryRow(stmts, byLower.get(lower))) removed += 1;
        }
        for (const [lower, word] of additions) {
          const existing = byLower.get(lower);
          if (this._upsertDictionaryWord(stmts, word, existing, source, { isReAdd: true })) {
            added += 1;
          }
        }
      })();

      return { success: true, added, removed };
    } catch (error) {
      debugLogger.error("Error applying dictionary changes", { error: error.message }, "database");
      throw error;
    }
  }

  // Replace the entire dictionary: anything absent from `words` is deleted.
  // Only for deliberate replace-everything callers (settings restore, clear
  // all, first write into an empty database). Everything else wants
  // applyDictionaryChanges.
  //
  // Diff-based so unchanged rows keep their source/created_at/cloud_id.
  setDictionary(words, sourceForNewWords = "manual") {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const incomingByLower = this._normalizeDictionaryWords(words);
      const { rows, byLower } = this._dictionaryRows();
      const stmts = this._dictionaryWriteStatements();

      this.db.transaction(() => {
        for (const existing of rows) {
          if (incomingByLower.has(foldKey(existing.word))) continue;
          this._deleteDictionaryRow(stmts, existing);
        }
        for (const [lower, word] of incomingByLower) {
          this._upsertDictionaryWord(stmts, word, byLower.get(lower), sourceForNewWords);
        }
      })();

      return { success: true };
    } catch (error) {
      debugLogger.error("Error setting dictionary", { error: error.message }, "database");
      throw error;
    }
  }

  // First write of a renderer's cached list, for a database that has never
  // held one. Once any account has rows here, a cache this scope can't see in
  // SQLite is another scope's, and writing it would copy that list into this one.
  seedDictionary(words) {
    if (!this.db) throw new Error("Database not initialized");
    if (this.db.prepare("SELECT 1 FROM custom_dictionary LIMIT 1").get()) {
      return { success: true, seeded: false };
    }
    return { ...this.setDictionary(words), seeded: true };
  }

  getSharedDictionary(workspaceId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const entries = this.db
        .prepare(
          `SELECT cloud_id, space_id, word, added_by_user_id, created_at, updated_at
           FROM shared_dictionary_entries WHERE workspace_id = ?
           ORDER BY created_at ASC, cloud_id ASC`
        )
        .all(workspaceId)
        .map((row) => ({
          cloudId: row.cloud_id,
          spaceId: row.space_id ?? null,
          word: row.word,
          addedByUserId: row.added_by_user_id ?? null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }));
      const hiddenIds = this.db
        .prepare(
          "SELECT entry_id FROM shared_dictionary_hides WHERE workspace_id = ? ORDER BY entry_id ASC"
        )
        .all(workspaceId)
        .map((row) => row.entry_id);
      const metaRow = this.db
        .prepare("SELECT * FROM shared_dictionary_meta WHERE workspace_id = ?")
        .get(workspaceId);
      return { entries, hiddenIds, meta: this._parseSharedDictionaryMeta(metaRow) };
    } catch (error) {
      debugLogger.error("Error getting shared dictionary", { error: error.message }, "database");
      throw error;
    }
  }

  _parseSharedDictionaryMeta(row) {
    if (!row) return null;
    try {
      const scopes = JSON.parse(row.scopes_json);
      const contributors = JSON.parse(row.contributors_json);
      if (!Array.isArray(scopes) || !Array.isArray(contributors)) return null;
      return { scopes, contributors, paused: row.paused === 1, syncedAt: row.synced_at };
    } catch {
      return null;
    }
  }

  getSnippets() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const scope = this._ownedRowScope("snippets");
      return this.db
        .prepare(
          `SELECT trigger, replacement FROM snippets WHERE deleted_at IS NULL AND ${scope.sql} ORDER BY id ASC`
        )
        .all(...scope.params);
    } catch (error) {
      debugLogger.error("Error getting snippets", { error: error.message }, "database");
      throw error;
    }
  }

  setSnippets(snippets) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }

      const incomingByLower = new Map();
      for (const raw of Array.isArray(snippets) ? snippets : []) {
        if (!raw || typeof raw !== "object") continue;
        const trigger = typeof raw.trigger === "string" ? raw.trigger.trim() : "";
        const replacement = typeof raw.replacement === "string" ? raw.replacement.trim() : "";
        if (!trigger || !replacement) continue;
        if (trigger.length > MAX_SNIPPET_TRIGGER_LENGTH) continue;
        const lower = foldKey(trigger);
        if (!incomingByLower.has(lower)) incomingByLower.set(lower, { trigger, replacement });
      }
      const cleaned = Array.from(incomingByLower.values());
      const incomingLower = new Set(incomingByLower.keys());

      const scope = this._ownedRowScope("snippets");
      const existingRows = this.db
        .prepare(`SELECT * FROM snippets WHERE ${scope.sql}`)
        .all(...scope.params);
      const existingByLower = rowsByFoldedKey(existingRows, "trigger");

      // As with dictionary words, the deleter pushes an unattributed tombstone.
      const tombstone = this.db.prepare(
        "UPDATE snippets SET deleted_at = datetime('now'), updated_at = datetime('now'), sync_status = 'pending', account_id = COALESCE(account_id, ?) WHERE id = ? AND deleted_at IS NULL"
      );
      const restore = this.db.prepare(
        "UPDATE snippets SET deleted_at = NULL, trigger = ?, replacement = ?, updated_at = datetime('now'), sync_status = 'pending' WHERE id = ?"
      );
      const updateActive = this.db.prepare(
        "UPDATE snippets SET trigger = ?, replacement = ?, updated_at = datetime('now'), sync_status = 'pending' WHERE id = ? AND (trigger != ? OR replacement != ?)"
      );
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO snippets (trigger, replacement, client_snippet_id, sync_status, updated_at, account_id) VALUES (?, ?, ?, 'pending', datetime('now'), ?)"
      );

      this.db.transaction(() => {
        for (const existing of existingRows) {
          if (incomingLower.has(foldKey(existing.trigger))) continue;
          if (existing.deleted_at) continue;
          if (existing.cloud_id) {
            this._dropHiddenDuplicates("snippets", existing.trigger);
            tombstone.run(this.activeAccountId, existing.id);
          } else {
            this._hardDeleteKeyedRow("snippets", existing.id, existing);
          }
        }

        for (const snippet of cleaned) {
          const existing = existingByLower.get(foldKey(snippet.trigger));
          if (existing) {
            if (existing.deleted_at) {
              restore.run(snippet.trigger, snippet.replacement, existing.id);
            } else {
              updateActive.run(
                snippet.trigger,
                snippet.replacement,
                existing.id,
                snippet.trigger,
                snippet.replacement
              );
            }
            continue;
          }
          insert.run(snippet.trigger, snippet.replacement, randomUUID(), this.activeAccountId);
        }
      })();

      return { success: true };
    } catch (error) {
      debugLogger.error("Error setting snippets", { error: error.message }, "database");
      throw error;
    }
  }

  // As seedDictionary.
  seedSnippets(snippets) {
    if (!this.db) throw new Error("Database not initialized");
    if (this.db.prepare("SELECT 1 FROM snippets LIMIT 1").get()) {
      return { success: true, seeded: false };
    }
    return { ...this.setSnippets(snippets), seeded: true };
  }

  getSkillStates() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const toIso = (value) => parseDbTimestamp(value)?.toISOString() ?? null;
      return (
        this.db
          // julianday reads both the local and the cloud's ISO timestamps, which sort apart as text.
          .prepare(
            "SELECT * FROM skills WHERE deleted_at IS NULL ORDER BY julianday(created_at) DESC, id DESC"
          )
          .all()
          .map((row) => ({
            name: row.name,
            enabled: row.enabled === 1,
            contentHash: row.content_hash,
            lastUsedAt: toIso(row.last_used_at),
            createdAt: toIso(row.created_at),
            updatedAt: toIso(row.updated_at),
          }))
      );
    } catch (error) {
      debugLogger.error("Error getting skill states", { error: error.message }, "database");
      throw error;
    }
  }

  // Inserts the row (on unless told otherwise) or updates the states given. A change, or a
  // name coming back after an uninstall, stamps updated_at and waits for Cloud backup.
  upsertSkillState(name, { enabled, contentHash } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare(
          `INSERT INTO skills
             (name, enabled, content_hash, client_skill_id, sync_status, created_at, updated_at)
           VALUES (@name, COALESCE(@enabled, 1), @contentHash, @clientId, 'pending',
             ${SKILL_NOW}, ${SKILL_NOW})
           ON CONFLICT(name) DO UPDATE SET
             enabled = COALESCE(@enabled, enabled),
             content_hash = COALESCE(@contentHash, content_hash),
             sync_status = CASE WHEN ${SKILL_CHANGED} THEN 'pending' ELSE sync_status END,
             updated_at = CASE WHEN ${SKILL_CHANGED} THEN ${SKILL_NOW} ELSE updated_at END,
             cloud_id = CASE WHEN deleted_at IS NOT NULL THEN NULL ELSE cloud_id END,
             client_skill_id = CASE WHEN deleted_at IS NOT NULL THEN @clientId ELSE client_skill_id END,
             created_at = CASE WHEN deleted_at IS NOT NULL THEN ${SKILL_NOW} ELSE created_at END,
             last_used_at = CASE WHEN deleted_at IS NOT NULL THEN NULL ELSE last_used_at END,
             deleted_at = NULL`
        )
        .run({
          name,
          enabled: enabled === undefined ? null : Number(enabled),
          contentHash: contentHash ?? null,
          clientId: randomUUID(),
        });
    } catch (error) {
      debugLogger.error("Error saving skill state", { error: error.message }, "database");
      throw error;
    }
  }

  // Journals need tombstones and sync metadata as well as the visible skill state.
  getSkillStateForRecovery(name) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.prepare("SELECT * FROM skills WHERE name = ?").get(name) ?? null;
    } catch (error) {
      debugLogger.error(
        "Error getting skill state for recovery",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  // Recovery restores the original timestamps too, without recording a new content change.
  restoreSkillState(name, state) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (state === null) {
        this.db.prepare("DELETE FROM skills WHERE name = ?").run(name);
        return;
      }
      const toSkillTimestamp = (value) => toDbTimestamp(value)?.replace(/(?:\.000)?Z$/, "") ?? null;
      // Older journals stored only the public state; keep their existing sync identity.
      const row = Object.hasOwn(state, "content_hash")
        ? state
        : {
            ...this.getSkillStateForRecovery(name),
            enabled: Number(state.enabled),
            content_hash: state.contentHash,
            last_used_at: toSkillTimestamp(state.lastUsedAt),
            created_at: toSkillTimestamp(state.createdAt),
            updated_at: toSkillTimestamp(state.updatedAt),
          };
      this.db
        .prepare(
          `INSERT INTO skills (id, name, enabled, content_hash, last_used_at, created_at, updated_at,
             client_skill_id, cloud_id, sync_status, deleted_at, synced_hash)
           VALUES (@id, @name, @enabled, @contentHash, @lastUsedAt, @createdAt, @updatedAt,
             @clientId, @cloudId, @syncStatus, @deletedAt, @syncedHash)
           ON CONFLICT(name) DO UPDATE SET
             enabled = excluded.enabled,
             content_hash = excluded.content_hash,
             last_used_at = excluded.last_used_at,
             created_at = excluded.created_at,
             updated_at = excluded.updated_at,
             client_skill_id = excluded.client_skill_id,
             cloud_id = excluded.cloud_id,
             sync_status = excluded.sync_status,
             deleted_at = excluded.deleted_at,
             synced_hash = excluded.synced_hash`
        )
        .run({
          name,
          id: row.id ?? null,
          enabled: row.enabled,
          contentHash: row.content_hash,
          lastUsedAt: row.last_used_at,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          clientId: Object.hasOwn(row, "client_skill_id") ? row.client_skill_id : randomUUID(),
          cloudId: row.cloud_id ?? null,
          syncStatus: row.sync_status ?? "pending",
          deletedAt: row.deleted_at ?? null,
          syncedHash: row.synced_hash ?? null,
        });
    } catch (error) {
      debugLogger.error("Error restoring skill state", { error: error.message }, "database");
      throw error;
    }
  }

  setSkillEnabled(name, enabled) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const result = this.db
        .prepare(
          `UPDATE skills SET
             sync_status = CASE WHEN enabled IS NOT @enabled THEN 'pending' ELSE sync_status END,
             updated_at = CASE WHEN enabled IS NOT @enabled THEN ${SKILL_NOW} ELSE updated_at END,
             enabled = @enabled
           WHERE name = @name AND deleted_at IS NULL`
        )
        .run({ name, enabled: Number(enabled) });
      return result.changes > 0;
    } catch (error) {
      debugLogger.error("Error switching skill", { error: error.message }, "database");
      throw error;
    }
  }

  markSkillUsed(name) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db.prepare("UPDATE skills SET last_used_at = datetime('now') WHERE name = ?").run(name);
    } catch (error) {
      debugLogger.error("Error marking skill used", { error: error.message }, "database");
      throw error;
    }
  }

  // A skill Cloud backup holds stays as a tombstone until its delete is pushed.
  deleteSkillState(name) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare(
          `UPDATE skills SET deleted_at = ${SKILL_NOW}, updated_at = ${SKILL_NOW},
             sync_status = 'pending'
           WHERE name = ? AND cloud_id IS NOT NULL AND deleted_at IS NULL`
        )
        .run(name);
      this.db.prepare("DELETE FROM skills WHERE name = ? AND cloud_id IS NULL").run(name);
    } catch (error) {
      debugLogger.error("Error deleting skill state", { error: error.message }, "database");
      throw error;
    }
  }

  saveNote(
    title,
    content,
    noteType = "personal",
    sourceFile = null,
    audioDuration = null,
    folderId = null,
    spaceId = null,
    transcript = null,
    recordingCopyOf = null
  ) {
    return this._insertNote(
      title,
      content,
      noteType,
      sourceFile,
      audioDuration,
      folderId,
      spaceId,
      transcript,
      randomUUID(),
      recordingCopyOf
    );
  }

  _insertNote(
    title,
    content,
    noteType,
    sourceFile,
    audioDuration,
    folderId,
    spaceId,
    transcript,
    clientNoteId,
    recordingCopyOf
  ) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      let folderFallback = null;
      if (folderId) {
        // D2: a note's space always follows its folder's space.
        const folder = this._getFolderInAccountScope(folderId);
        if (!folder) throw new Error("Folder not found in the active account scope");
        spaceId = folder.space_id;
        // A folder whose delete is pending would take the note with it when the
        // delete lands, so a recording or upload finishing there goes to the top
        // of the folder's space instead.
        if (this._folderDeletePending(folder)) {
          folderFallback = { reason: "folder_deleted", folderId };
          folderId = null;
        }
      } else {
        if (spaceId == null) spaceId = this.getPrivateSpaceId();
        const space = this.getSpace(spaceId);
        if (!space) throw new Error("Space not found in the active account scope");
        const defaultFolderName = noteType === "meeting" ? "Meetings" : "Personal";
        if (space.kind === "private") {
          folderId = this._privateDefaultFolderId(spaceId, space.account_id, defaultFolderName);
        } else {
          const folderScope = this._accountScopeCondition("folders");
          const defaultFolder = this.db
            .prepare(
              `SELECT id FROM folders
               WHERE name = ? AND is_default = 1 AND space_id = ? AND ${folderScope.sql}`
            )
            .get(defaultFolderName, spaceId, ...folderScope.params);
          folderId = defaultFolder?.id || null;
        }
      }
      const accountId = this._accountIdForSpace(spaceId);
      const stmt = this.db.prepare(
        "INSERT INTO notes (title, content, content_sync_operation, note_type, source_file, audio_duration_seconds, folder_id, space_id, client_note_id, account_id, transcript) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      const result = stmt.run(
        title,
        content,
        typedTextOperation(content),
        noteType,
        sourceFile,
        audioDuration,
        folderId,
        spaceId,
        clientNoteId,
        accountId,
        transcript
      );

      const fetchStmt = this.db.prepare("SELECT * FROM notes WHERE id = ?");
      const note = fetchStmt.get(result.lastInsertRowid);

      // A rescue copy is a new note. Voice evidence stays on the note that
      // captured it; copying those UUIDs would train the same segment twice.
      if (noteType === "meeting" && Number.isSafeInteger(recordingCopyOf))
        require("./sync/adapters/transcriptEdition").recordingMoved(this, recordingCopyOf, note.id);
      if (transcript) require("./sync/adapters/transcriptEdition").capturePending(this, note.id);
      return { success: true, note, ...(folderFallback && { folderFallback }) };
    } catch (error) {
      debugLogger.error("Error saving note", { error: error.message }, "notes");
      throw error;
    }
  }

  tutorialBinding(id) {
    if (!this.tutorialDatabaseReady || !this.db?.open) throw Error("Notes database unavailable");
    return this.db
      .prepare(
        "SELECT draft_id, note_id, owner_account_id FROM tutorial_publications WHERE draft_id = ?"
      )
      .get(id);
  }

  pendingTutorialCaptureWarning(owner) {
    if (owner === undefined || owner !== this.activeAccountId) return null;
    return (
      this.db
        .prepare(
          `
      SELECT p.draft_id FROM tutorial_publications p JOIN notes n ON n.id = p.note_id
      WHERE p.owner_account_id IS ? AND p.capture_warning = 1 AND n.deleted_at IS NULL
      ORDER BY p.rowid LIMIT 1
    `
        )
        .pluck()
        .get(owner) ?? null
    );
  }

  dismissTutorialCaptureWarning(id, owner) {
    if (owner === undefined || owner !== this.activeAccountId || !isTutorialId(id)) return false;
    return (
      this.db
        .prepare(
          "UPDATE tutorial_publications SET capture_warning = 0 WHERE draft_id = ? AND owner_account_id IS ?"
        )
        .run(id, owner).changes > 0
    );
  }

  restoreLegacyTutorialCaptureWarning(id, owner) {
    if (owner === undefined || owner !== this.activeAccountId) tutorialFail("not_found");
    this.db
      .prepare(
        "UPDATE tutorial_publications SET capture_warning = 1 WHERE draft_id = ? AND owner_account_id IS ? AND capture_warning IS NULL"
      )
      .run(id, owner);
  }

  lookupTutorialPublication(id, owner) {
    if (!isTutorialId(id) || owner === undefined || owner !== this.activeAccountId)
      tutorialFail("not_found");
    const binding = this.tutorialBinding(id);
    if (!binding) return { state: "absent" };
    if (binding.owner_account_id !== owner) tutorialFail("not_found");
    const note = this.getNote(binding.note_id);
    if (!note) {
      // A row outside this account's current scope is never an insertion opportunity.
      return { state: "removed" };
    }
    if (note.note_type !== "tutorial") tutorialFail("note_save_failed", "save");
    return { state: note.deleted_at ? "tombstoned" : "live", noteId: note.id };
  }

  commitTutorialNote(manifest, content, transcript) {
    const { id, ownerAccountId, title, durationMs } = manifest;
    return this.db
      .transaction(() => {
        const binding = this.lookupTutorialPublication(id, ownerAccountId);
        if (binding.state === "live")
          return { inserted: false, note: this.getNote(binding.noteId) };
        if (binding.state !== "absent") tutorialFail("note_deleted", "save");
        let note = this.getNoteByClientId(id);
        const inserted = !note;
        if (note) {
          if (
            note.note_type !== "tutorial" ||
            note.account_id !== ownerAccountId ||
            this.getSpace(note.space_id)?.kind !== "private"
          )
            tutorialFail("note_save_failed", "save");
        } else {
          note = this._insertNote(
            title,
            content,
            "tutorial",
            null,
            durationMs / 1000,
            null,
            this.getPrivateSpaceId(),
            transcript,
            id
          ).note;
        }
        this.db
          .prepare(
            "INSERT INTO tutorial_publications (draft_id,note_id,owner_account_id,capture_warning) VALUES (?,?,?,?)"
          )
          .run(id, note.id, ownerAccountId, manifest.screenshotsIncomplete === true ? 1 : 0);
        return { inserted, note };
      })
      .immediate();
  }

  hasOtherTutorialOwner(noteId, owner) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM tutorial_publications WHERE note_id = ? AND owner_account_id IS NOT ? LIMIT 1"
      )
      .get(noteId, owner);
  }

  tutorialPackageIds(noteId, owner) {
    return this.db
      .prepare(
        "SELECT draft_id FROM tutorial_publications WHERE note_id = ? AND owner_account_id IS ? ORDER BY draft_id"
      )
      .pluck()
      .all(noteId, owner);
  }

  // Observe every deletion path, including bulk SQL inside other transactions.
  // The callback schedules a fresh read after the synchronous transaction ends.
  observeTutorialNoteChanges(schedule) {
    this.db.function("schedule_tutorial_reconciliation", () => {
      schedule();
      return null;
    });
    this.db.exec(`
      CREATE TEMP TRIGGER IF NOT EXISTS tutorial_note_removed AFTER DELETE ON notes
      WHEN EXISTS (SELECT 1 FROM tutorial_publications WHERE note_id = OLD.id)
      BEGIN SELECT schedule_tutorial_reconciliation(); END;
      CREATE TEMP TRIGGER IF NOT EXISTS tutorial_note_visibility AFTER UPDATE OF deleted_at ON notes
      WHEN NEW.deleted_at IS NOT OLD.deleted_at AND EXISTS (SELECT 1 FROM tutorial_publications WHERE note_id = OLD.id)
      BEGIN SELECT schedule_tutorial_reconciliation(); END;
    `);
  }

  /**
   * Bulk-insert externally imported notes (e.g. a Granola CSV export).
   * Unlike saveNote, rows carry their own client_note_id and original
   * created_at/updated_at; the UNIQUE client_note_id index makes re-imports
   * idempotent (duplicates are skipped, never overwritten).
   */
  importNotes(rows, { noteType = "meeting", folderName = "Imported" } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const spaceId = this.getPrivateSpaceId();
      const accountId = this._accountIdForSpace(spaceId);

      let folderId = null;
      try {
        const folderScope = this._accountScopeCondition("folders");
        // A subfolder of that name is the user's own and takes no imports.
        const existing = this.db
          .prepare(
            `SELECT id FROM folders
             WHERE name = ? AND space_id = ? AND parent_folder_id IS NULL AND deleted_at IS NULL
               AND ${folderScope.sql}`
          )
          .get(folderName, spaceId, ...folderScope.params);
        folderId = existing?.id ?? this.createFolder(folderName, spaceId)?.folder?.id ?? null;
      } catch (folderError) {
        debugLogger.error(
          "Import folder resolution failed; importing without a folder",
          { error: folderError.message },
          "notes"
        );
      }

      const insert = this.db.prepare(`
        INSERT INTO notes (client_note_id, title, content, content_sync_operation, note_type, source_file,
          folder_id, space_id, account_id, transcript, participants, sync_status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending',
          COALESCE(?, datetime('now')), COALESCE(?, datetime('now')))
        ON CONFLICT(client_note_id) DO NOTHING
      `);

      // A note that moved into a teamspace took a new client id (D39), so
      // the source key it stored is what still recognises it.
      const importedSources = this._storedNoteValues(
        "source_file",
        rows.map((row) => row.sourceFile).filter(Boolean)
      );

      let imported = 0;
      let skipped = 0;
      const noteIds = [];
      const errors = [];
      this.db.transaction(() => {
        for (const row of rows) {
          try {
            if (row.sourceFile && importedSources.has(row.sourceFile)) {
              skipped++;
              continue;
            }
            const result = insert.run(
              row.clientNoteId,
              row.title,
              row.content,
              typedTextOperation(row.content),
              noteType,
              row.sourceFile,
              folderId,
              spaceId,
              accountId,
              row.transcript,
              row.participants,
              row.createdAt,
              row.createdAt
            );
            if (result.changes === 1) {
              imported++;
              noteIds.push(Number(result.lastInsertRowid));
              if (row.sourceFile) importedSources.add(row.sourceFile);
            } else {
              skipped++;
            }
          } catch (rowError) {
            errors.push({ clientNoteId: row.clientNoteId, error: rowError.message });
          }
        }
      })();

      return { success: true, imported, skipped, folderId, noteIds, errors };
    } catch (error) {
      debugLogger.error("Error importing notes", { error: error.message }, "notes");
      throw error;
    }
  }

  // The values of a notes column already stored, among the ones given.
  _storedNoteValues(column, values) {
    const stored = new Set();
    for (let i = 0; i < values.length; i += 500) {
      const chunk = values.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(",");
      for (const value of this.db
        .prepare(`SELECT ${column} FROM notes WHERE ${column} IN (${placeholders})`)
        .pluck()
        .all(...chunk)) {
        stored.add(value);
      }
    }
    return stored;
  }

  // The import rows importNotes would skip: their client id or their source
  // key is already stored. Answers their client ids.
  getImportedClientNoteIds(rows) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const clientIds = this._storedNoteValues(
        "client_note_id",
        rows.map((row) => row.clientNoteId)
      );
      const sources = this._storedNoteValues(
        "source_file",
        rows.map((row) => row.sourceFile).filter(Boolean)
      );
      return rows
        .filter(
          (row) =>
            clientIds.has(row.clientNoteId) || (row.sourceFile && sources.has(row.sourceFile))
        )
        .map((row) => row.clientNoteId);
    } catch (error) {
      debugLogger.error("Error checking imported notes", { error: error.message }, "notes");
      throw error;
    }
  }

  getNote(id) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const accountScope = this._accountScopeCondition("notes");
      const stmt = this.db.prepare(`SELECT * FROM notes WHERE id = ? AND ${accountScope.sql}`);
      return stmt.get(id, ...accountScope.params) || null;
    } catch (error) {
      debugLogger.error("Error getting note", { error: error.message }, "notes");
      throw error;
    }
  }

  getNoteByCloudId(cloudId) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const accountScope = this._accountScopeCondition("notes");
      const stmt = this.db.prepare(
        `SELECT * FROM notes
         WHERE cloud_id = ? AND deleted_at IS NULL AND ${accountScope.sql}
         LIMIT 1`
      );
      return stmt.get(cloudId, ...accountScope.params) || null;
    } catch (error) {
      debugLogger.error("Error getting note by cloud_id", { error: error.message }, "notes");
      throw error;
    }
  }

  getNotes(noteType = null, limit = 100, folderId = null, spaceId = null, spaceIds = null) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const conditions = ["deleted_at IS NULL"];
      const params = [];
      const accountScope = this._accountScopeCondition("notes");
      conditions.push(accountScope.sql);
      params.push(...accountScope.params);
      if (noteType) {
        conditions.push("note_type = ?");
        params.push(noteType);
      }
      if (folderId != null) {
        conditions.push("folder_id = ?");
        params.push(folderId);
      } else if (spaceId != null) {
        // spaceId without folderId lists a space's root: folderless notes only.
        conditions.push("folder_id IS NULL");
      }
      if (spaceId != null) {
        conditions.push("space_id = ?");
        params.push(spaceId);
      }
      const spaceList = noteSpaceListCondition("space_id", spaceIds);
      if (spaceList) {
        conditions.push(spaceList.sql);
        params.push(spaceList.param);
      }
      const where = `WHERE ${conditions.join(" AND ")}`;
      const stmt = this.db.prepare(`SELECT * FROM notes ${where} ORDER BY updated_at DESC LIMIT ?`);
      params.push(limit);
      return stmt.all(...params);
    } catch (error) {
      debugLogger.error("Error getting notes", { error: error.message }, "notes");
      throw error;
    }
  }

  // Unlike getNotes(null, limit, null, spaceId) — which is root-only — this
  // lists every note in the space, foldered or not (space overview list).
  getNotesForSpace(spaceId, limit = 50) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("notes");
      return this.db
        .prepare(
          `SELECT * FROM notes
           WHERE space_id = ? AND deleted_at IS NULL AND ${accountScope.sql}
           ORDER BY updated_at DESC LIMIT ?`
        )
        .all(spaceId, ...accountScope.params, limit);
    } catch (error) {
      debugLogger.error("Error getting notes for space", { error: error.message }, "notes");
      throw error;
    }
  }

  getNoteIdsInFolder(folderId) {
    return this.getNoteIdsInScope(null, folderId);
  }

  getSubfolders(folderId) {
    const accountScope = this._accountScopeCondition("folders");
    return this.db
      .prepare(
        `SELECT * FROM folders
         WHERE parent_folder_id = ? AND deleted_at IS NULL AND ${accountScope.sql}
           AND folders.space_id = (SELECT parent.space_id FROM folders parent WHERE parent.id = ?)`
      )
      .all(folderId, ...accountScope.params, folderId);
  }

  // Authoritative scope membership for note reads. Scope filters are applied
  // here, at the source of truth, never from cached or denormalized copies:
  // a note moved since a cache was written still carries its old space there.
  getNoteIdsInScope(spaceId = null, folderId = null, candidateIds = null, spaceIds = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (candidateIds && candidateIds.length === 0) return [];
      const conditions = ["deleted_at IS NULL"];
      const params = [];
      const accountScope = this._accountScopeCondition("notes");
      conditions.push(accountScope.sql);
      params.push(...accountScope.params);
      if (candidateIds) {
        conditions.push(`id IN (${candidateIds.map(() => "?").join(", ")})`);
        params.push(...candidateIds);
      }
      if (spaceId != null) {
        conditions.push("space_id = ?");
        params.push(spaceId);
      }
      if (folderId != null) {
        conditions.push(FOLDER_SUBTREE_NOTE_FILTER);
        params.push(folderId, folderId);
      }
      const spaceList = noteSpaceListCondition("space_id", spaceIds);
      if (spaceList) {
        conditions.push(spaceList.sql);
        params.push(spaceList.param);
      }
      return this.db
        .prepare(`SELECT id FROM notes WHERE ${conditions.join(" AND ")}`)
        .all(...params)
        .map((row) => row.id);
    } catch (error) {
      debugLogger.error("Error getting scoped note ids", { error: error.message }, "notes");
      throw error;
    }
  }

  getNoteUndos() {
    return this.noteUndoReady ? noteUndo.getNoteUndos(this) : [];
  }

  claimNoteUndo(token) {
    return this.noteUndoReady && noteUndo.claimNoteUndo(this, token);
  }

  undoNoteUpdate(token) {
    if (!this.noteUndoReady) return { success: false, error: "note_changed" };
    return noteUndo.undoNoteUpdate(this, token);
  }

  discardNoteUndo(id, token) {
    if (this.noteUndoReady) noteUndo.discardNoteUndo(this, id, token);
  }

  _notifyChangedMeetingInvite(previous, note) {
    if (!previous || (previous.calendar_event_id || null) === (note.calendar_event_id || null))
      return;
    // A cloud sync or undo can wrap this write in another transaction. Read the
    // final link after commit so a rolled-back change cannot end a live meeting.
    if (this.db.inTransaction) queueMicrotask(() => this.onCalendarEventsUpdated?.(note.id));
    else this.onCalendarEventsUpdated?.(note.id);
  }

  updateNote(id, updates, options) {
    if (options?.undoable && this.noteUndoReady) {
      return noteUndo.updateNoteWithUndo(this, id, updates, options.expected, options.turn);
    }
    try {
      if (!this.db) throw new Error("Database not initialized");
      const previous = this.getNote(id);
      if (!previous) return { success: false, error: "Note not found" };
      // A tombstone takes no write but one to its own deleted_at: a late save
      // (a recording's periodic save into a note deleted meanwhile) would queue
      // text nobody will see, and the delete removes it later anyway.
      if (previous.deleted_at && updates?.deleted_at === undefined) {
        return { success: false, error: "Note was deleted", code: NOTE_DELETED };
      }
      updates = { ...updates };
      if (updates.transcript !== undefined && updates.people_present === undefined) {
        const present = peoplePresentFromTranscript(updates.transcript, previous.people_present);
        if (present != null && present !== (previous.people_present || null)) {
          updates.people_present = present;
        }
      }
      if (updates.transcript !== undefined) {
        const content = updates.content !== undefined ? updates.content : previous.content;
        const summary =
          updates.enhanced_content !== undefined
            ? updates.enhanced_content
            : previous.enhanced_content;
        const bumped = summaryHashIfHiddenChange({
          storedHash: previous.enhanced_at_content_hash,
          enhancedContent: summary,
          content,
          previousTranscript: previous.transcript,
          nextTranscript: updates.transcript,
          nextHash: updates.enhanced_at_content_hash,
        });
        if (bumped !== undefined) updates.enhanced_at_content_hash = bumped;
      }
      // An unlink is stored as "" so it syncs: the cloud keeps a NULL as "unchanged".
      if (updates.calendar_event_id === null && previous.calendar_event_id != null) {
        updates.calendar_event_id = "";
      }
      const clears = updates.clear_fields ?? [];
      if (!Array.isArray(clears) || clears.some((field) => !NOTE_TEXT_FIELDS.includes(field))) {
        return { success: false, error: "Invalid note clear fields" };
      }
      for (const field of NOTE_TEXT_FIELDS) {
        delete updates[`${field}_sync_operation`];
        delete updates[`${field}_edit_generation`];
        if (clears.includes(field)) {
          if (
            updates[field] != null &&
            (typeof updates[field] !== "string" || updates[field].trim())
          ) {
            return { success: false, error: "A clear cannot include nonempty text" };
          }
          updates[field] = field === "content" ? "" : null;
          updates[`${field}_sync_operation`] = "clear";
          if (field === "enhanced_content") {
            for (const key of SUMMARY_CLEARED_METADATA) updates[key] = null;
          }
        } else if (
          typeof updates[field] === "string" &&
          updates[field].trim() &&
          updates[field] !== previous[field]
        ) {
          updates[`${field}_sync_operation`] = "set";
        } else if (updates[field] !== undefined && !updates[field]?.trim()) {
          // Preserve the existing local save contract, but never turn an
          // untrusted blank into a sync operation.
          updates[`${field}_sync_operation`] =
            !previous[field]?.trim() && previous[`${field}_sync_operation`] === "clear"
              ? "clear"
              : null;
        }
      }
      if (
        !clears.includes("enhanced_content") &&
        (updates.enhanced_content === undefined || updates.enhanced_content?.trim()) &&
        (updates.enhanced_content ?? previous.enhanced_content)?.trim() &&
        SUMMARY_METADATA.some((key) => updates[key] !== undefined && updates[key] !== previous[key])
      ) {
        updates.enhanced_content_sync_operation = "set";
      }
      delete updates.clear_fields;
      delete updates.account_id;
      delete updates.cloud_revision;
      delete updates.cloud_create_rejected;
      delete updates.cloud_create_pending;
      delete updates.cloud_create_attempted;
      const newIdentity =
        updates.client_note_id && updates.client_note_id !== previous.client_note_id;
      if (updates.cloud_id === null || newIdentity) {
        updates.cloud_revision = null;
        updates.cloud_create_rejected = 0;
        updates.cloud_create_pending = null;
      }
      // A new identity has never been sent. A note that only lost its cloud link
      // keeps its identity, which an earlier create may have stored.
      if (newIdentity) updates.cloud_create_attempted = 0;
      if (updates.folder_id != null) {
        // D2: a note's space always follows its folder's space. A folder whose
        // delete is pending would take the note with it when the delete lands.
        const folder = this._getFolderInAccountScope(updates.folder_id);
        if (folder && !this._folderDeletePending(folder)) {
          updates = { ...updates, space_id: folder.space_id };
        } else return { success: false, error: "Folder not found" };
      }
      if (updates.space_id !== undefined) {
        if (!this.getSpace(updates.space_id)) {
          return { success: false, error: "Space not found" };
        }
        updates.account_id = this._accountIdForSpace(updates.space_id);
        // A team note the cloud holds never moves to a Private (D31). Identity
        // forks null the cloud_id in the same write, so they still land there;
        // an unlinked note can still move.
        const current = this.db
          .prepare(
            "SELECT n.space_id, n.cloud_id, n.is_shared, s.kind AS space_kind FROM notes n LEFT JOIN spaces s ON s.id = n.space_id WHERE n.id = ?"
          )
          .get(id);
        if (current && current.space_id !== updates.space_id) {
          const targetSpace = this.getSpace(updates.space_id);
          if (
            targetSpace.kind === "team" &&
            !this._sameWorkspaceForTeamMove(current.space_id, targetSpace)
          ) {
            return { success: false, error: "Cannot move between workspaces" };
          }
          const newKind = this.db
            .prepare("SELECT kind FROM spaces WHERE id = ?")
            .get(updates.space_id)?.kind;
          const keepsCloudId =
            updates.cloud_id === undefined ? current.cloud_id != null : updates.cloud_id != null;
          if (current.space_kind === "private" && newKind === "private") {
            // Private placement changes retain ownership and cloud identity.
            if (!this._ownPrivateSpaces(current.space_id, updates.space_id)) {
              return { success: false, error: "Space not found" };
            }
          } else if (current.space_kind === "team" && newKind === "private" && keepsCloudId) {
            return teamRowSyncedRefusal();
          } else if (newKind === "team") {
            updates = { ...updates, left_team: 0 };
          }
        }
      }
      const allowedFields = [
        "content_sync_operation",
        "enhanced_content_sync_operation",
        "cloud_revision",
        "cloud_create_rejected",
        "cloud_create_pending",
        "cloud_create_attempted",
        "title",
        "content",
        "enhanced_content",
        "enhancement_prompt",
        "enhancement_template_id",
        "enhanced_at_content_hash",
        "folder_id",
        "space_id",
        "transcript",
        "calendar_event_id",
        "participants",
        "people_present",
        "diarization_enabled",
        "expected_speaker_count",
        "meeting_type",
        "sync_status",
        "deleted_at",
        "client_note_id",
        "cloud_id",
        "cloud_updated_at",
        "owner_user_id",
        "updated_by_user_id",
        "left_team",
        "account_id",
      ];
      const fields = [];
      const values = [];
      for (const [key, value] of Object.entries(updates)) {
        if (allowedFields.includes(key) && value !== undefined) {
          fields.push(`${key} = ?`);
          values.push(value);
        }
      }
      if (fields.length === 0) return { success: false };
      // Undo can return to the submitted text within the same SQLite second.
      // Keep that newer intent distinct from the in-flight request snapshot.
      for (const field of NOTE_TEXT_FIELDS) {
        const keys = [
          field,
          `${field}_sync_operation`,
          ...(field === "enhanced_content" ? SUMMARY_METADATA : []),
        ];
        if (
          clears.includes(field) ||
          keys.some((key) => updates[key] !== undefined && updates[key] !== previous[key])
        ) {
          fields.push(`${field}_edit_generation = ${field}_edit_generation + 1`);
        }
      }
      // Placement changes need Backup just like content edits.
      if (!("sync_status" in updates)) fields.push("sync_status = 'pending'");
      fields.push("updated_at = CURRENT_TIMESTAMP");
      values.push(id);
      const accountScope = this._accountScopeCondition("notes");
      const stmt = this.db.prepare(
        `UPDATE notes SET ${fields.join(", ")} WHERE id = ? AND ${accountScope.sql}`
      );
      const result = stmt.run(...values, ...accountScope.params);
      if (result.changes === 0) return { success: false, error: "Note not found" };
      const fetchStmt = this.db.prepare("SELECT * FROM notes WHERE id = ?");
      const note = fetchStmt.get(id);
      if (updates.transcript !== undefined)
        require("./sync/adapters/transcriptEdition").capturePending(this, id);
      this._notifyChangedMeetingInvite(previous, note);
      return { success: true, note };
    } catch (error) {
      debugLogger.error("Error updating note", { error: error.message }, "notes");
      throw error;
    }
  }

  getFolders(spaceId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const conditions = ["deleted_at IS NULL"];
      const params = [];
      const accountScope = this._accountScopeCondition("folders");
      conditions.push(accountScope.sql);
      params.push(...accountScope.params);
      // A cloud-bound legacy default cannot represent this account once its
      // own same-named default exists. Keep the raw row for its owner's sync.
      conditions.push(`NOT (
        folders.account_id IS NULL AND folders.cloud_id IS NOT NULL AND folders.is_default = 1
        AND folders.space_id IN (SELECT id FROM spaces WHERE kind = 'private')
        AND EXISTS (
          SELECT 1 FROM folders own
          WHERE own.space_id = folders.space_id AND own.name = folders.name
            AND own.account_id = ? AND own.is_default = 1 AND own.deleted_at IS NULL
        )
      )`);
      params.push(this.activeAccountId);
      if (spaceId != null) {
        conditions.push("space_id = ?");
        params.push(spaceId);
      }
      return this.db
        .prepare(
          `SELECT * FROM folders WHERE ${conditions.join(" AND ")} ORDER BY sort_order ASC, created_at ASC`
        )
        .all(...params);
    } catch (error) {
      debugLogger.error("Error getting folders", { error: error.message }, "notes");
      throw error;
    }
  }

  createFolder(name, spaceId = null, parentFolderId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const trimmed = (name || "").trim();
      if (!trimmed) return { success: false, error: "Folder name is required" };
      if (spaceId == null) spaceId = this.getPrivateSpaceId();
      if (!this.getSpace(spaceId)) {
        return { success: false, error: "Space not found" };
      }
      if (parentFolderId != null) {
        const parentError = this._folderParentError(null, parentFolderId, spaceId);
        if (parentError) return { success: false, error: parentError };
        if (this._isReservedSubfolderName(spaceId, trimmed)) {
          return reservedSubfolderNameRefusal(trimmed);
        }
      }
      const accountScope = this._accountScopeCondition("folders");
      const existing = this.db
        .prepare(
          `SELECT name, parent_folder_id FROM folders
           WHERE name = ? AND space_id = ? AND ${FOLDER_NAME_TAKEN_FILTER}
             AND ${accountScope.sql}`
        )
        .get(trimmed, spaceId, ...accountScope.params);
      if (existing) return this._folderNameTaken(existing);
      const maxOrder = this.db
        .prepare("SELECT MAX(sort_order) as max_order FROM folders WHERE space_id = ?")
        .get(spaceId);
      const sortOrder = (maxOrder?.max_order ?? 0) + 1;
      const clientFolderId = randomUUID();
      const accountId = this._accountIdForSpace(spaceId);
      const result = this.db
        .prepare(
          "INSERT INTO folders (name, sort_order, space_id, parent_folder_id, client_folder_id, account_id) VALUES (?, ?, ?, ?, ?, ?)"
        )
        .run(trimmed, sortOrder, spaceId, parentFolderId, clientFolderId, accountId);
      const folder = this.db
        .prepare("SELECT * FROM folders WHERE id = ?")
        .get(result.lastInsertRowid);
      return { success: true, folder };
    } catch (error) {
      debugLogger.error("Error creating folder", { error: error.message }, "notes");
      throw error;
    }
  }

  deleteAccountData(accountId) {
    if (!this.db) throw new Error("Database not initialized");
    if (!accountId || accountId !== this.activeAccountId) {
      throw new Error("Account deletion must match the active account scope");
    }

    // Private spaces go with their account. Misplaced device and foreign
    // notes must leave first, since their folder's owner is not their owner.
    const deletedSpaceIds = this.db
      .prepare("SELECT id FROM spaces WHERE kind = 'private' AND account_id = ? ORDER BY id")
      .all(accountId)
      .map((row) => row.id);
    const deletedNoteIds = this.db
      .prepare(
        `SELECT notes.id
         FROM notes
         JOIN spaces ON spaces.id = notes.space_id
         WHERE spaces.kind = 'private' AND notes.account_id = ?
         ORDER BY notes.id`
      )
      .all(accountId)
      .map((row) => row.id);
    const deletedFolderIds = this.db
      .prepare(
        `SELECT folders.id
         FROM folders
         JOIN spaces ON spaces.id = folders.space_id
         WHERE spaces.kind = 'private' AND folders.account_id = ?
         ORDER BY folders.id`
      )
      .all(accountId)
      .map((row) => row.id);

    // The account's own history, chats, words and snippets, in every space. Rows
    // from before attribution are the account's too if nobody else used this
    // device; otherwise they may be someone else's, and stay.
    const legacyRowsAreOwned = !this.hasOtherAccountRows();
    const owned = (tableName) =>
      legacyRowsAreOwned
        ? `(account_id = ? OR (account_id IS NULL AND ${tableName}.legacy_unattributed != 0))`
        : "account_id = ?";
    const deletedTranscriptionIds = this.db
      .prepare(`SELECT id FROM transcriptions WHERE ${owned("transcriptions")} ORDER BY id`)
      .all(accountId)
      .map((row) => row.id);

    const notePlaceholders = deletedNoteIds.map(() => "?").join(", ");
    const folderPlaceholders = deletedFolderIds.map(() => "?").join(", ");
    let relocatedNotes = [];
    const spacePlaceholders = deletedSpaceIds.map(() => "?").join(", ");
    const deleteRows = () => {
      const privateHomeOf = (ownerId) =>
        ownerId == null
          ? (this._standInPrivateSpaceId() ?? this._insertPrivateSpace(null, null))
          : this._defaultPrivateSpaceIdOf(ownerId);
      const preservedFolders = this.db
        .prepare(
          `SELECT folders.* FROM folders JOIN spaces ON spaces.id = folders.space_id
           WHERE spaces.kind = 'private' AND spaces.account_id = ? AND folders.account_id IS NOT ?`
        )
        .all(accountId, accountId);
      const preservedChats = this.db
        .prepare(
          `SELECT * FROM agent_conversations WHERE note_id IS NULL AND account_id IS NOT ?
           AND ((folder_id IS NULL AND space_id IN (SELECT value FROM json_each(?)))
             OR folder_id IN (SELECT value FROM json_each(?)))`
        )
        .all(
          accountId,
          JSON.stringify(deletedSpaceIds),
          JSON.stringify(preservedFolders.map(({ id }) => id))
        );
      for (const folder of preservedFolders) {
        const targetSpaceId = privateHomeOf(folder.account_id);
        const name = folder.deleted_at
          ? folder.name
          : this._uniqueFolderName(targetSpaceId, folder.account_id, folder.name, folder.id);
        this.db
          .prepare("UPDATE folders SET space_id = ?, name = ? WHERE id = ?")
          .run(targetSpaceId, name, folder.id);
      }
      for (const chat of preservedChats) {
        const targetSpaceId = privateHomeOf(chat.account_id);
        const folder =
          chat.folder_id == null
            ? null
            : this.db.prepare("SELECT space_id FROM folders WHERE id = ?").get(chat.folder_id);
        this.db
          .prepare("UPDATE agent_conversations SET space_id = ?, folder_id = ? WHERE id = ?")
          .run(targetSpaceId, folder?.space_id === targetSpaceId ? chat.folder_id : null, chat.id);
      }
      const preservedNotes = this.db
        .prepare(
          `SELECT notes.*, spaces.account_id AS space_account_id FROM notes
           JOIN spaces ON spaces.id = notes.space_id AND spaces.kind = 'private'
           WHERE notes.account_id IS NOT ? AND (spaces.account_id = ?
             OR notes.folder_id IN (SELECT value FROM json_each(?)))`
        )
        .all(
          accountId,
          accountId,
          JSON.stringify([...deletedFolderIds, ...preservedFolders.map(({ id }) => id)])
        );
      const releaseNote = this.db.prepare(
        "UPDATE notes SET space_id = ?, folder_id = ?, sync_status = 'pending', updated_at = datetime('now') WHERE id = ?"
      );
      for (const note of preservedNotes) {
        const targetSpaceId =
          note.space_account_id === note.account_id
            ? note.space_id
            : privateHomeOf(note.account_id);
        const folder =
          note.folder_id == null
            ? null
            : this.db
                .prepare("SELECT space_id, account_id FROM folders WHERE id = ?")
                .get(note.folder_id);
        const folderId =
          folder?.space_id === targetSpaceId && folder.account_id === note.account_id
            ? note.folder_id
            : null;
        releaseNote.run(targetSpaceId, folderId, note.id);
        this.db
          .prepare(
            "UPDATE agent_conversations SET space_id = NULL, folder_id = NULL WHERE note_id = ?"
          )
          .run(note.id);
      }
      relocatedNotes = preservedNotes.map(({ id }) =>
        this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id)
      );
      const conversationConditions = [owned("agent_conversations")];
      const conversationParams = [accountId];
      if (deletedSpaceIds.length > 0) {
        conversationConditions.push(`space_id IN (${spacePlaceholders})`);
        conversationParams.push(...deletedSpaceIds);
      }
      if (deletedNoteIds.length > 0) {
        conversationConditions.push(`note_id IN (${notePlaceholders})`);
        conversationParams.push(...deletedNoteIds);
      }
      if (deletedFolderIds.length > 0) {
        conversationConditions.push(`folder_id IN (${folderPlaceholders})`);
        conversationParams.push(...deletedFolderIds);
      }
      const conversationIds = this.db
        .prepare(`SELECT id FROM agent_conversations WHERE ${conversationConditions.join(" OR ")}`)
        .all(...conversationParams)
        .map((row) => row.id);
      if (conversationIds.length > 0) {
        const conversationPlaceholders = conversationIds.map(() => "?").join(", ");
        // Chats are personal in every space, so one in a team folder another
        // account's held delete journaled goes too; its restore can't find it.
        this.db
          .prepare(
            `DELETE FROM optimistic_folder_delete_rows WHERE entity_type = 'conversation' AND entity_id IN (${conversationPlaceholders})`
          )
          .run(...conversationIds);
        this.db
          .prepare(
            `DELETE FROM agent_messages WHERE conversation_id IN (${conversationPlaceholders})`
          )
          .run(...conversationIds);
        this.db
          .prepare(`DELETE FROM agent_conversations WHERE id IN (${conversationPlaceholders})`)
          .run(...conversationIds);
      }

      if (deletedNoteIds.length > 0) {
        this.db
          .prepare(`DELETE FROM speaker_mappings WHERE note_id IN (${notePlaceholders})`)
          .run(...deletedNoteIds);
        this.db
          .prepare(`DELETE FROM note_speaker_embeddings WHERE note_id IN (${notePlaceholders})`)
          .run(...deletedNoteIds);
        // Ownership fixtures open a partial schema that never creates this
        // table. A missing table is nothing to purge.
        if (this._hasVoiceEvidenceTable()) {
          this.db
            .prepare(`DELETE FROM voice_evidence WHERE note_id IN (${notePlaceholders})`)
            .run(...deletedNoteIds);
        }
        this.db
          .prepare(`DELETE FROM notes WHERE id IN (${notePlaceholders})`)
          .run(...deletedNoteIds);
      }
      if (deletedFolderIds.length > 0) {
        this.db
          .prepare(
            `DELETE FROM optimistic_folder_delete_rows WHERE folder_id IN (${folderPlaceholders})`
          )
          .run(...deletedFolderIds);
        this.db
          .prepare(`DELETE FROM folders WHERE id IN (${folderPlaceholders})`)
          .run(...deletedFolderIds);
      }
      if (deletedSpaceIds.length > 0) {
        this.db
          .prepare(`DELETE FROM spaces WHERE id IN (${spacePlaceholders})`)
          .run(...deletedSpaceIds);
      }
      for (const table of ["transcriptions", "custom_dictionary", "snippets"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE ${owned(table)}`).run(accountId);
      }
      // Invite links go with the person. Seeded people with no account id leave
      // with this account when no other account has used the device.
      if (
        this.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'people'")
          .get()
      ) {
        const peopleOwned = legacyRowsAreOwned
          ? "(account_id = ? OR account_id IS NULL)"
          : "account_id = ?";
        this.db
          .prepare(
            `DELETE FROM person_invite_contacts WHERE person_id IN (SELECT id FROM people WHERE ${peopleOwned})`
          )
          .run(accountId);
        this.db.prepare(`DELETE FROM people WHERE ${peopleOwned}`).run(accountId);
      }
      this.db.prepare("DELETE FROM actions WHERE account_id = ?").run(accountId);
      this.db.prepare("DELETE FROM analytics_events WHERE account_id = ?").run(accountId);
      this.db.prepare("DELETE FROM analytics_clear_requests WHERE account_id = ?").run(accountId);
      this.db
        .prepare("DELETE FROM analytics_account_clear_state WHERE account_scope = ?")
        .run(accountId);
      this.db.prepare("DELETE FROM connector_actions WHERE account_id = ?").run(accountId);
      if (
        this.db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'salesforce_exports'"
          )
          .get()
      ) {
        this.db.prepare("DELETE FROM salesforce_exports WHERE account_id = ?").run(accountId);
      }
      this.db.prepare("DELETE FROM space_accounts WHERE account_id = ?").run(accountId);
      // Earlier preview builds kept import metadata; account deletion still clears it.
      if (
        this.db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'private_note_import_history'"
          )
          .get()
      ) {
        this.db
          .prepare("DELETE FROM private_note_import_history WHERE account_id = ?")
          .run(accountId);
      }
      this.db.prepare("DELETE FROM device_accounts WHERE account_id = ?").run(accountId);
      this.db.prepare("DELETE FROM account_workspace_scopes WHERE account_id = ?").run(accountId);
      this.db.prepare("DELETE FROM stand_in_ownership_checks WHERE account_id = ?").run(accountId);
      this.db
        .prepare(
          `DELETE FROM workspace_names WHERE workspace_id NOT IN
             (SELECT workspace_id FROM spaces WHERE workspace_id IS NOT NULL)`
        )
        .run();
    };

    if (typeof this.db.transaction === "function") {
      this.db.transaction(deleteRows)();
    } else {
      this.db.exec("BEGIN");
      try {
        deleteRows();
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }

    return { deletedNoteIds, deletedFolderIds, deletedTranscriptionIds, relocatedNotes };
  }

  deleteFolder(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const folder = this._getFolderInAccountScope(id);
      if (folder?.deleted_at) return { success: false, error: "Folder not found" };
      if (!folder) return { success: false, error: "Folder not found" };
      if (folder.is_default) return { success: false, error: "Cannot delete default folders" };
      // Subfolders go first, each with its own delete journal, so a denied or
      // confirmed DELETE settles every folder on its own. A subfolder the server
      // never saw settles with its parent, whose DELETE can still be denied.
      const folders = [...this.getSubfolders(id), folder];
      const noteIds = [];
      const relocatedNotes = [];
      this.db.transaction(() => {
        for (const target of folders) {
          const removed = this._deleteFolderRows(
            target,
            target.id !== id && folder.cloud_id != null
          );
          noteIds.push(...removed.noteIds);
          relocatedNotes.push(...removed.relocatedNotes);
        }
      })();
      return {
        success: true,
        id,
        folderIds: folders.map((target) => target.id),
        noteIds,
        relocatedNotes,
      };
    } catch (error) {
      debugLogger.error("Error deleting folder", { error: error.message }, "notes");
      throw error;
    }
  }

  // Runs inside deleteFolder's transaction.
  _deleteFolderRows(folder, heldByParentDelete) {
    const { id } = folder;
    const allChildNotes = "SELECT id FROM notes WHERE folder_id = ?";
    const childNotes = `${allChildNotes} AND deleted_at IS NULL`;
    const accountScope = this._accountScopeCondition("notes");
    const noteIds = this.db
      .prepare(`${childNotes} AND ${accountScope.sql}`)
      .all(id, ...accountScope.params)
      .map((row) => row.id);
    const relocatedNotes = this._releaseOutOfScopeChildNotes(id);
    if (!folder.cloud_id && !heldByParentDelete) {
      // There is no server operation to deny. Local-only folders can
      // finalize immediately, including their local-only child content.
      this._tombstoneSentNotesOfUnsyncedFolder(id);
      this._retireConversationsWhere(`note_id IN (${allChildNotes})`, [id], {
        scrubSyncedMessages: true,
      });
      this._deleteSpeakerRowsForNotes(allChildNotes, id);
      this.db.prepare("DELETE FROM notes WHERE folder_id = ?").run(id);
      this._retireConversationsWhere("folder_id = ?", [id], {
        scrubSyncedMessages: true,
      });
      this.db.prepare("DELETE FROM folders WHERE id = ?").run(id);
      return { noteIds, relocatedNotes };
    }

    const journal = this.db.prepare(
      `INSERT OR IGNORE INTO optimistic_folder_delete_rows
           (folder_id, entity_type, entity_id, original_sync_status,
            original_deleted_at, original_updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
    );
    journal.run(
      id,
      "folder",
      id,
      folder.sync_status ?? "synced",
      folder.deleted_at ?? null,
      folder.updated_at ?? null
    );

    const activeNotes = this.db.prepare(
      "SELECT id, sync_status, deleted_at, updated_at FROM notes WHERE folder_id = ? AND deleted_at IS NULL"
    );
    for (const note of activeNotes.all(id)) {
      journal.run(
        id,
        "note",
        note.id,
        note.sync_status ?? "pending",
        note.deleted_at ?? null,
        note.updated_at ?? null
      );
    }

    // Only live conversations belong to this rollback. A tombstone that
    // predates the folder action is an independent user-requested delete
    // and must remain pending on both denial and confirmation.
    const activeConversations = this.db
      .prepare(
        `SELECT id, sync_status, deleted_at, updated_at
           FROM agent_conversations
           WHERE deleted_at IS NULL
             AND (folder_id = ? OR note_id IN (${childNotes}))`
      )
      .all(id, id);
    for (const conversation of activeConversations) {
      journal.run(
        id,
        "conversation",
        conversation.id,
        conversation.sync_status ?? "pending",
        conversation.deleted_at ?? null,
        conversation.updated_at ?? null
      );
    }

    // Keep every child row and message body in place while hiding them
    // from normal readers and all per-note/per-conversation sync queues.
    this.db
      .prepare(
        `UPDATE notes
           SET deleted_at = datetime('now'), sync_status = 'folder_delete_pending',
               updated_at = datetime('now')
           WHERE id IN (
             SELECT entity_id FROM optimistic_folder_delete_rows
             WHERE folder_id = ? AND entity_type = 'note'
           )`
      )
      .run(id);
    this.db
      .prepare(
        `UPDATE agent_conversations
           SET deleted_at = datetime('now'), sync_status = 'folder_delete_pending',
               updated_at = datetime('now')
           WHERE id IN (
             SELECT entity_id FROM optimistic_folder_delete_rows
             WHERE folder_id = ? AND entity_type = 'conversation'
           )`
      )
      .run(id);
    this.db
      .prepare(
        `UPDATE folders
           SET deleted_at = datetime('now'), updated_at = datetime('now'),
               sync_status = 'pending'
           WHERE id = ?`
      )
      .run(id);
    return { noteIds, relocatedNotes };
  }

  renameFolder(id, name) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const folder = this._getFolderInAccountScope(id);
      if (folder?.deleted_at) return { success: false, error: "Folder not found" };
      if (!folder) return { success: false, error: "Folder not found" };
      if (folder.is_default) return { success: false, error: "Cannot rename default folders" };
      const trimmed = (name || "").trim();
      if (!trimmed) return { success: false, error: "Folder name is required" };
      if (
        folder.parent_folder_id != null &&
        this._isReservedSubfolderName(folder.space_id, trimmed)
      ) {
        return reservedSubfolderNameRefusal(trimmed);
      }
      const folderScope = this._accountScopeCondition("folders");
      const existing = this.db
        .prepare(
          `SELECT name, parent_folder_id FROM folders
           WHERE name = ? AND space_id = ? AND id != ? AND ${FOLDER_NAME_TAKEN_FILTER}
             AND ${folderScope.sql}`
        )
        .get(trimmed, folder.space_id, id, ...folderScope.params);
      if (existing) return this._folderNameTaken(existing);
      this.db
        .prepare(
          "UPDATE folders SET name = ?, sync_status = 'pending', updated_at = datetime('now') WHERE id = ?"
        )
        .run(trimmed, id);
      const updated = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
      return { success: true, folder: updated };
    } catch (error) {
      debugLogger.error("Error renaming folder", { error: error.message }, "notes");
      throw error;
    }
  }

  moveFolderToSpace(id, spaceId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const folder = this._getFolderInAccountScope(id);
      if (folder?.deleted_at) return { success: false, error: "Folder not found" };
      if (!folder) return { success: false, error: "Folder not found" };
      if (folder.is_default) return { success: false, error: "Cannot move default folders" };
      const space = this.getSpace(spaceId);
      if (!space) return { success: false, error: "Space not found" };
      if (folder.space_id === spaceId) return { success: true, folder, notes: [] };
      const folderScope = this._accountScopeCondition("folders");
      // Subfolders move with their parent; a subfolder moved on its own
      // becomes a top-level folder in the target space.
      const children = this.getSubfolders(id);
      const folderIds = [id, ...children.map((child) => child.id)];
      const names = [folder.name, ...children.map((child) => child.name)];
      const reservedChild = children.find((child) =>
        this._isReservedSubfolderName(spaceId, child.name)
      );
      if (reservedChild) return reservedSubfolderNameRefusal(reservedChild.name);
      const placeholders = (values) => values.map(() => "?").join(", ");
      const inFolders = `IN (${placeholders(folderIds)})`;
      const existing = this.db
        .prepare(
          `SELECT name, parent_folder_id FROM folders
           WHERE name IN (${placeholders(names)}) AND space_id = ? AND ${FOLDER_NAME_TAKEN_FILTER}
             AND ${folderScope.sql}`
        )
        .get(...names, spaceId, ...folderScope.params);
      if (existing) return this._folderNameTaken(existing);
      if (space.kind === "team" && !this._sameWorkspaceForTeamMove(folder.space_id, space)) {
        return { success: false, error: "Cannot move between workspaces" };
      }
      const oldKind = this.db
        .prepare("SELECT kind FROM spaces WHERE id = ?")
        .get(folder.space_id)?.kind;
      // Private placement changes keep their cloud identities and follow Backup consent.
      const localMove = oldKind === "private" && space.kind === "private";
      if (localMove && !this._ownPrivateSpaces(folder.space_id, spaceId)) {
        return { success: false, error: "Space not found" };
      }
      // A team folder the cloud holds, or one holding a note it holds, stays
      // in its teamspace (D31). Its subfolders and their notes count too,
      // since they move with it.
      if (oldKind === "team" && space.kind === "private") {
        const syncedFolder = children.some((child) => child.cloud_id);
        const syncedNote = this.db
          .prepare(
            `SELECT 1 FROM notes WHERE folder_id ${inFolders} AND deleted_at IS NULL AND cloud_id IS NOT NULL LIMIT 1`
          )
          .get(...folderIds);
        if (folder.cloud_id || syncedFolder || syncedNote) return teamRowSyncedRefusal();
      }
      const nextAccountId = this._accountIdForSpace(spaceId);
      const notes = this.db.transaction(() => {
        if (localMove) {
          this.db
            .prepare(
              `UPDATE folders SET space_id = ?, account_id = ?, sync_status = 'pending', updated_at = CURRENT_TIMESTAMP,
                 parent_folder_id = (CASE WHEN id = ? THEN NULL ELSE parent_folder_id END)
               WHERE id ${inFolders}`
            )
            .run(spaceId, nextAccountId, id, ...folderIds);
          this.db
            .prepare(
              `UPDATE notes SET space_id = ?, account_id = ?, sync_status = CASE WHEN deleted_at IS NULL THEN 'pending' ELSE sync_status END, updated_at = CASE WHEN deleted_at IS NULL THEN CURRENT_TIMESTAMP ELSE updated_at END WHERE folder_id ${inFolders} AND space_id = ?`
            )
            .run(spaceId, nextAccountId, ...folderIds, folder.space_id);
        } else {
          // A scope move updates the same cloud rows so Backup leaves no personal duplicate.
          this.db
            .prepare(
              `UPDATE folders SET space_id = ?, account_id = ?, sync_status = 'pending', updated_at = datetime('now'), left_team = 0,
                 parent_folder_id = (CASE WHEN id = ? THEN NULL ELSE parent_folder_id END)
               WHERE id ${inFolders}`
            )
            .run(spaceId, nextAccountId, id, ...folderIds);
          this.db
            .prepare(
              `UPDATE notes SET space_id = ?, account_id = ?, sync_status = 'pending', updated_at = datetime('now'), left_team = 0 WHERE folder_id ${inFolders} AND deleted_at IS NULL`
            )
            .run(spaceId, nextAccountId, ...folderIds);
        }
        this.db
          .prepare(`UPDATE agent_conversations SET space_id = ? WHERE folder_id ${inFolders}`)
          .run(spaceId, ...folderIds);
        return this.db
          .prepare(`SELECT * FROM notes WHERE folder_id ${inFolders} AND deleted_at IS NULL`)
          .all(...folderIds);
      })();
      const updated = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
      return { success: true, folder: updated, notes };
    } catch (error) {
      debugLogger.error("Error moving folder to space", { error: error.message }, "spaces");
      throw error;
    }
  }

  setFolderParent(id, parentFolderId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const folder = this._getFolderInAccountScope(id);
      if (!folder || folder.deleted_at) return { success: false, error: "Folder not found" };
      if (parentFolderId != null) {
        const parentError = this._folderParentError(folder, parentFolderId, folder.space_id);
        if (parentError) return { success: false, error: parentError };
        if (this._isReservedSubfolderName(folder.space_id, folder.name)) {
          return reservedSubfolderNameRefusal(folder.name);
        }
      }
      if (folder.parent_folder_id === parentFolderId) return { success: true, folder };
      this.db
        .prepare(
          "UPDATE folders SET parent_folder_id = ?, sync_status = 'pending', updated_at = datetime('now') WHERE id = ?"
        )
        .run(parentFolderId, id);
      const updated = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
      return { success: true, folder: updated };
    } catch (error) {
      debugLogger.error("Error setting folder parent", { error: error.message }, "notes");
      throw error;
    }
  }

  getFolderNoteCounts() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // folder_id NULL rows are space-root notes; grouping by space_id too
      // attributes them per space so the tree shows true space totals.
      const accountScope = this._accountScopeCondition("notes");
      return this.db
        .prepare(
          `SELECT space_id, folder_id, COUNT(*) as count
           FROM notes
           WHERE deleted_at IS NULL AND ${accountScope.sql}
           GROUP BY space_id, folder_id`
        )
        .all(...accountScope.params);
    } catch (error) {
      debugLogger.error("Error getting folder note counts", { error: error.message }, "notes");
      throw error;
    }
  }

  // The private space a note goes to when its creator names none. Signed
  // out, the stand-in. Signed in, the account's own row for the workspace
  // (the active one unless another is named); for the default workspace, or
  // one not known yet, the account's default row. Made the first time.
  getPrivateSpaceId(workspaceId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountId = this.activeAccountId;
      if (!accountId) {
        return this._standInPrivateSpaceId() ?? this._insertPrivateSpace(null, null);
      }
      const target = workspaceIdOrNull(workspaceId) ?? this.activeWorkspaceId ?? null;
      if (target == null || target === this.defaultWorkspaceId) {
        return this.getDefaultPrivateSpaceId();
      }
      return (
        this._findPrivateSpace(accountId, target) ?? this._insertPrivateSpace(accountId, target)
      );
    } catch (error) {
      debugLogger.error("Error getting private space id", { error: error.message }, "spaces");
      throw error;
    }
  }

  // The account's default private space. With the default workspace known,
  // that workspace's row; unknown (main forgets the workspaces on an account
  // change in a running session, and a launch may have no saved scope), the
  // row the account last bound as its default. Failing
  // that, its pending row (no workspace yet), which bindDefaultPrivateSpace
  // binds, made if missing: for an account that has never bound, or whose
  // new default has no row before its bind. Signed out, the stand-in.
  getDefaultPrivateSpaceId() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountId = this.activeAccountId;
      if (!accountId) return this.getPrivateSpaceId();
      return this._defaultPrivateSpaceIdOf(accountId, this.defaultWorkspaceId);
    } catch (error) {
      debugLogger.error(
        "Error getting default private space id",
        { error: error.message },
        "spaces"
      );
      throw error;
    }
  }

  // Any account's default private space. With its default workspace unknown,
  // the row it last bound as its default.
  _defaultPrivateSpaceIdOf(accountId, defaultWorkspaceId = null) {
    // A known default without a row yet (it just changed, before its bind)
    // must not resolve to the earlier default's row: the note would stay
    // there once the new one is bound.
    const known = defaultWorkspaceId
      ? this._findPrivateSpace(accountId, defaultWorkspaceId)
      : this._boundDefaultPrivateSpace(accountId);
    return (
      known ?? this._findPrivateSpace(accountId, null) ?? this._insertPrivateSpace(accountId, null)
    );
  }

  // Where a team note forked out of its teamspace goes: its account's Private
  // for the teamspace's workspace when main knows that workspace (the active
  // or the default one), else the account's default Private. A workspace main
  // doesn't know may be one the account has lost, and a row made for it would
  // keep the note where no workspace shows it. Main starts a launch from the
  // account's saved scope, forgets it on an account change in a running
  // session (D43), and knows none for an account that isn't signed in.
  // No account: the stand-in.
  _forkPrivateSpaceId(workspaceId, accountId = this.activeAccountId) {
    if (accountId == null) {
      return this._standInPrivateSpaceId() ?? this._insertPrivateSpace(null, null);
    }
    if (accountId !== this.activeAccountId) return this._defaultPrivateSpaceIdOf(accountId);
    const workspace = workspaceIdOrNull(workspaceId);
    const known =
      workspace != null &&
      (workspace === this.activeWorkspaceId || workspace === this.defaultWorkspaceId);
    return known ? this.getPrivateSpaceId(workspace) : this.getDefaultPrivateSpaceId();
  }

  // Where merging puts a team note's other edit. Merging runs as the database
  // opens, before anyone signs in, when main knows no workspace: the owner's
  // Private for the note's workspace is used when this device already has
  // one. None is made here, since the workspace may be one the owner lost; a
  // lost workspace's row moves to the default with the rest of its Private.
  // Otherwise, as any fork.
  _detachedPrivateSpaceId(workspaceId, ownerId) {
    const workspace = workspaceIdOrNull(workspaceId);
    const existing =
      ownerId != null && workspace != null ? this._findPrivateSpace(ownerId, workspace) : null;
    return existing ?? this._forkPrivateSpaceId(workspace, ownerId);
  }

  _sameWorkspaceForTeamMove(sourceId, target) {
    const source = this.getSpace(sourceId);
    if (!source) return false;
    const sourceWorkspace =
      source.workspace_id ?? (source.kind === "private" ? this.defaultWorkspaceId : null);
    return Boolean(
      sourceWorkspace && target.workspace_id && sourceWorkspace === target.workspace_id
    );
  }

  // Every one of these is a live private space of the signed-in account.
  _ownPrivateSpaces(...spaceIds) {
    if (!this.activeAccountId) return false;
    const own = this.db.prepare(
      `SELECT 1 FROM spaces
       WHERE id = ? AND kind = 'private' AND account_id = ? AND deleted_at IS NULL`
    );
    return spaceIds.every((id) => own.get(id, this.activeAccountId));
  }

  // Legacy cloud rows have no workspace placement. Preserve their known local
  // Private section; an explicit workspace UUID can move it.
  _keepsPrivatePlacement(currentSpaceId, targetSpaceId) {
    if (currentSpaceId == null || currentSpaceId === targetSpaceId) return false;
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM spaces current_space
           JOIN spaces target_space ON target_space.id = ?
           WHERE current_space.id = ? AND current_space.kind = 'private'
             AND target_space.kind = 'private' AND current_space.deleted_at IS NULL
             AND current_space.account_id = target_space.account_id`
        )
        .get(targetSpaceId, currentSpaceId)
    );
  }

  _findPrivateSpace(accountId, workspaceId) {
    return (
      this.db
        .prepare(
          `SELECT id FROM spaces
           WHERE kind = 'private' AND account_id IS ? AND workspace_id IS ? AND deleted_at IS NULL
           ORDER BY id LIMIT 1`
        )
        .get(accountId, workspaceId)?.id ?? null
    );
  }

  _boundDefaultPrivateSpace(accountId) {
    return (
      this.db
        .prepare(
          `SELECT id FROM spaces
           WHERE kind = 'private' AND account_id = ? AND is_default_private = 1
             AND deleted_at IS NULL
           ORDER BY id LIMIT 1`
        )
        .get(accountId)?.id ?? null
    );
  }

  _insertPrivateSpace(accountId, workspaceId) {
    return Number(
      this.db
        .prepare(
          `INSERT INTO spaces (client_space_id, kind, name, sort_order, sync_status, account_id, workspace_id)
           VALUES (?, 'private', 'Personal', 0, 'synced', ?, ?)`
        )
        .run(randomUUID(), accountId, workspaceId).lastInsertRowid
    );
  }

  // Which private spaces the active scope sees: the account's own, one per
  // workspace, or, signed out, the stand-in alone.
  _visiblePrivateSpaceCondition(tableName) {
    return this.activeAccountId
      ? { sql: `${tableName}.account_id = ?`, params: [this.activeAccountId] }
      : {
          sql: `(${tableName}.account_id IS NULL AND ${tableName}.workspace_id IS NULL)`,
          params: [],
        };
  }

  // The live folder of that name in a private space, its default first: a
  // folder the user made with a default's name still takes that default's
  // notes rather than leaving them at the root. A name is held at either level;
  // topLevelOnly finds only a folder that can stand for a default.
  _privateFolderNamed(
    spaceId,
    accountId,
    name,
    foreignCloudIds = [],
    { topLevelOnly = false, builtin = false } = {}
  ) {
    const matches =
      builtin && this.hasDefaultFolderKeys
        ? "(name = @name OR (is_default=1 AND default_key=lower(@name) AND parent_folder_id IS NULL))"
        : "name = @name";
    return (
      this.db
        .prepare(
          `SELECT id FROM folders
           WHERE space_id = @spaceId AND ${matches} AND deleted_at IS NULL
             AND (account_id IS NULL OR account_id IS @accountId)
             AND NOT (account_id IS NULL AND cloud_id IS NOT NULL
               AND cloud_id IN (SELECT value FROM json_each(@foreign)))
             ${topLevelOnly ? "AND parent_folder_id IS NULL" : ""}
           ORDER BY account_id IS @accountId DESC, is_default DESC, id LIMIT 1`
        )
        .get({ spaceId, name, accountId, foreign: JSON.stringify(foreignCloudIds) })?.id ?? null
    );
  }

  // Where a note with no folder goes in a private space: the default of that
  // name, made first if it's missing. A subfolder never stands for a default.
  _privateDefaultFolderId(spaceId, accountId, name) {
    this.ensureDefaultFolders(spaceId);
    return this._privateFolderNamed(spaceId, accountId, name, [], {
      topLevelOnly: true,
      builtin: true,
    });
  }

  // Gives a private space its own Personal and Meetings folders, the first
  // time a note needs one. A folder already holding the name (a default the
  // split moved or copied there, or one the user made) is kept as it is. A
  // subfolder holding it (one an older build made) leaves the default unmade:
  // the name can't be used twice in a space.
  ensureDefaultFolders(spaceId, foreignCloudIds = []) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const space = this.db
        .prepare("SELECT kind, account_id FROM spaces WHERE id = ? AND deleted_at IS NULL")
        .get(spaceId);
      if (space?.kind !== "private") return;
      const insert = this.db.prepare(
        `INSERT INTO folders (name, is_default, sort_order, client_folder_id, sync_status, space_id, account_id)
         VALUES (?, 1, ?, ?, 'synced', ?, ?)`
      );
      for (const { name, sortOrder } of PRIVATE_DEFAULT_FOLDERS) {
        if (
          this._privateFolderNamed(spaceId, space.account_id, name, foreignCloudIds, {
            builtin: true,
          }) != null
        ) {
          continue;
        }
        insert.run(name, sortOrder, randomUUID(), spaceId, space.account_id);
      }
    } catch (error) {
      debugLogger.error("Error ensuring default folders", { error: error.message }, "spaces");
      throw error;
    }
  }

  // "Name", or "Name (2)", "Name (3)"... while a folder in that space holds
  // it, as a preserved revoked folder is renamed.
  _uniqueFolderName(spaceId, accountId, name, exceptId = null) {
    const taken = this.db.prepare(
      `SELECT 1 FROM folders
       WHERE space_id = ? AND name = ? AND id IS NOT ?
         AND (account_id IS NULL OR account_id IS ?) AND ${FOLDER_NAME_TAKEN_FILTER}`
    );
    let candidate = name;
    for (let n = 2; taken.get(spaceId, candidate, exceptId, accountId); n++) {
      candidate = `${name} (${n})`;
    }
    return candidate;
  }

  // The default workspace's id is known: the account's pending row becomes
  // that workspace's. A row made for it meanwhile (the active workspace was
  // known first) takes in the pending row's notes, folders and chats instead.
  // The row is marked as the account's default, which it stays across
  // launches and sign-ins. A different default later (the old one's
  // ownership moved on, and the server made a new one) takes the mark; the
  // old row stays as its workspace's Private, notes and all.
  bindDefaultPrivateSpace(defaultWorkspaceId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const workspaceId = workspaceIdOrNull(defaultWorkspaceId);
      const accountId = this.activeAccountId;
      if (!workspaceId || !accountId) return;
      this.db.transaction(() => {
        let boundId = this._findPrivateSpace(accountId, workspaceId);
        const pendingId = this._findPrivateSpace(accountId, null);
        if (pendingId != null && boundId == null) {
          this.db
            .prepare("UPDATE spaces SET workspace_id = ? WHERE id = ?")
            .run(workspaceId, pendingId);
          boundId = pendingId;
        } else if (pendingId != null) {
          // Both rows are the default's Private (one made before main knew
          // the workspace was the default), so their namesakes become one (D41).
          this._mergePrivateSpace(pendingId, boundId, accountId, { foldNamesakes: true });
        }
        boundId ??= this._insertPrivateSpace(accountId, workspaceId);
        this.db
          .prepare(
            `UPDATE spaces SET is_default_private = 0
             WHERE kind = 'private' AND account_id = ? AND is_default_private = 1 AND id != ?`
          )
          .run(accountId, boundId);
        this.db.prepare("UPDATE spaces SET is_default_private = 1 WHERE id = ?").run(boundId);
      })();
      // Only once bound: defaults resolve to that row before the renderer's
      // next scope, and a bind that rolled back leaves main's default as it was.
      this.defaultWorkspaceId = workspaceId;
      this._saveWorkspaceScope();
    } catch (error) {
      debugLogger.error(
        "Error binding the default private space",
        { error: error.message },
        "spaces"
      );
      throw error;
    }
  }

  // Moves everything in one of the account's private spaces into another and
  // retires the emptied row. Cloud identities stay; placement changes queue
  // for Backup. A default folder (Personal, Meetings) and the target's folder
  // of that name (its default, else one the user made) become one: the one
  // no cloud holds and no held delete needs is retired after its notes, chats
  // and subfolders join the other, which takes the target folder's place. A
  // cloud-held folder always survives, so its link is never lost. With
  // foldNamesakes (two rows of the same workspace's Private, D41) every folder
  // folds that way. Folders fold only at the same level: top-level with
  // top-level, a subfolder with the same-named subfolder of the folder its
  // parent became. When both are held, or for any other folder whose name the
  // target holds (another workspace's Private, or another level), the moved
  // folder becomes "Name (2)" and stops being a default. A subfolder whose
  // parent changed is queued so its nesting syncs. Returns the live notes
  // moved, and the live folders moved rather than folded into a namesake.
  _mergePrivateSpace(fromId, toId, accountId, { foldNamesakes = false } = {}) {
    const sourceWorkspace = this.db
      .prepare("SELECT workspace_id FROM spaces WHERE id = ?")
      .get(fromId)?.workspace_id;
    const targetWorkspace = this.db
      .prepare("SELECT workspace_id FROM spaces WHERE id = ?")
      .get(toId)?.workspace_id;
    const placementUpdate =
      sourceWorkspace != null && sourceWorkspace !== targetWorkspace
        ? ", sync_status = CASE WHEN deleted_at IS NULL THEN 'pending' ELSE sync_status END, updated_at = CASE WHEN deleted_at IS NULL THEN CURRENT_TIMESTAMP ELSE updated_at END"
        : "";
    const moved = {
      notes: this.db
        .prepare("SELECT COUNT(*) AS count FROM notes WHERE space_id = ? AND deleted_at IS NULL")
        .get(fromId).count,
      folders: 0,
    };
    const moveFolder = this.db.prepare(
      `UPDATE folders SET space_id = ?, name = ?, is_default = ?, parent_folder_id = ?, account_id = COALESCE(account_id, ?)${placementUpdate} WHERE id = ?`
    );
    const queueNesting = this.db.prepare(
      `UPDATE folders SET sync_status = 'pending', updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND deleted_at IS NULL`
    );
    const targetNamed = this.db.prepare(
      `SELECT id, name, is_default, cloud_id FROM folders
       WHERE space_id = ? AND name = ? AND parent_folder_id IS ? AND deleted_at IS NULL
         AND (account_id IS NULL OR account_id IS ?)
       ORDER BY is_default DESC, id LIMIT 1`
    );
    const childrenOf = this.db.prepare("SELECT id FROM folders WHERE parent_folder_id = ?");
    const reparent = this.db.prepare("UPDATE folders SET parent_folder_id = ? WHERE id = ?");
    const foldNotes = this.db.prepare(
      `UPDATE notes SET space_id = ?, folder_id = ?, account_id = COALESCE(account_id, ?)${placementUpdate} WHERE folder_id = ?`
    );
    const foldChats = this.db.prepare(
      "UPDATE agent_conversations SET space_id = ?, folder_id = ? WHERE folder_id = ?"
    );
    const heldDelete = this.db.prepare(
      "SELECT 1 FROM optimistic_folder_delete_rows WHERE folder_id = ? LIMIT 1"
    );
    const retireFolder = this.db.prepare("DELETE FROM folders WHERE id = ?");
    // Top-level folders first, so each subfolder knows the folder its parent became.
    const folders = this.db
      .prepare(
        `SELECT id, name, is_default, cloud_id, deleted_at, parent_folder_id FROM folders
         WHERE space_id = ? ORDER BY parent_folder_id IS NOT NULL, id`
      )
      .all(fromId);
    const becameFolder = new Map();
    const retirable = (row) =>
      row.cloud_id == null &&
      !heldDelete.get(row.id) &&
      !this._protectSyncIdentity("folder", row.id);
    // A retired folder's subfolders join the survivor first, or deleting it
    // would leave them top-level (ON DELETE SET NULL) with nothing to sync.
    const fold = (fromFolderId, intoFolderId) => {
      foldNotes.run(toId, intoFolderId, accountId, fromFolderId);
      foldChats.run(toId, intoFolderId, fromFolderId);
      for (const child of childrenOf.all(fromFolderId)) {
        reparent.run(intoFolderId, child.id);
        queueNesting.run(child.id);
      }
      retireFolder.run(fromFolderId);
    };
    for (const folder of folders) {
      const parentId =
        folder.parent_folder_id == null
          ? null
          : (becameFolder.get(folder.parent_folder_id) ?? folder.parent_folder_id);
      const target =
        (folder.is_default || foldNamesakes) && !folder.deleted_at
          ? targetNamed.get(toId, folder.name, parentId, accountId)
          : null;
      if (target && retirable(folder)) {
        becameFolder.set(folder.id, target.id);
        fold(folder.id, target.id);
        continue;
      }
      becameFolder.set(folder.id, folder.id);
      if (!folder.deleted_at) moved.folders += 1;
      let name = folder.name;
      let isDefault = folder.is_default;
      if (target && retirable(target)) {
        // Retired first: the survivor takes its name.
        fold(target.id, folder.id);
        ({ name, is_default: isDefault } = target);
      } else if (!folder.deleted_at) {
        // A deleted folder holds no name, and keeps its own for a rollback.
        name = this._uniqueFolderName(toId, accountId, folder.name, folder.id);
        if (name !== folder.name) isDefault = 0;
      }
      moveFolder.run(toId, name, isDefault, parentId, accountId, folder.id);
      if (parentId !== folder.parent_folder_id) queueNesting.run(folder.id);
    }
    this.db
      .prepare(
        `UPDATE notes SET space_id = ?, account_id = COALESCE(account_id, ?)${placementUpdate} WHERE space_id = ?`
      )
      .run(toId, accountId, fromId);
    this.db
      .prepare(
        `UPDATE agent_conversations SET space_id = ?
         WHERE space_id = ? OR folder_id IN (SELECT id FROM folders WHERE space_id = ?)`
      )
      .run(toId, fromId, toId);
    this.db.prepare("UPDATE spaces SET deleted_at = datetime('now') WHERE id = ?").run(fromId);
    require("./sync/journal").syncSpaceMoved(this.db, fromId, toId);
    return moved;
  }

  // A workspace the account lost (left, removed from, or deleted) takes its
  // Private with it on no device: its notes, folders and chats move into the
  // default workspace's Private (null) or the named workspace's, folded as
  // the default's bind folds them, and the emptied row is retired. Placement
  // changes queue for Backup while keeping cloud identities. The
  // default's own Private never moves, since everything else lands there.
  // Signed out, or with no such row, nothing moves.
  relocatePrivateSpace(fromWorkspaceId, toWorkspaceId = null) {
    let moved = { notes: 0, folders: 0 };
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountId = this.activeAccountId;
      const from = workspaceIdOrNull(fromWorkspaceId);
      if (!accountId || !from) return moved;
      const to = workspaceIdOrNull(toWorkspaceId);
      this.db.transaction(() => {
        // Found by account and workspace: never the stand-in or a pending row.
        const sourceId = this._findPrivateSpace(accountId, from);
        if (sourceId == null) return;
        const isDefault = this.db
          .prepare("SELECT is_default_private FROM spaces WHERE id = ?")
          .get(sourceId).is_default_private;
        // The default stays where it is, before the target (which can make a
        // row) is resolved.
        let targetId = sourceId;
        if (!isDefault) {
          targetId = to == null ? this.getDefaultPrivateSpaceId() : this.getPrivateSpaceId(to);
        }
        if (targetId === sourceId) {
          debugLogger.warn(
            "Not relocating the default private space, or into itself",
            { sourceId, targetId },
            "spaces"
          );
          return;
        }
        moved = this._mergePrivateSpace(sourceId, targetId, accountId);
      })();
      return moved;
    } catch (error) {
      debugLogger.error("Error relocating a private space", { error: error.message }, "spaces");
      throw error;
    }
  }

  // Copy to Private: a new local note in one of the active account's private
  // spaces, holding the source's text, summary, transcript (its segments, and
  // the speakers named and voices kept for them) and meeting links. None of
  // the source's cloud identity, sharing or ownership comes along, and the
  // source stays as it was: the copy of a team note is the user's own, and
  // outlives the teamspace. Without a folder it goes where a new note of its
  // type goes. Null when the note, space or folder isn't the account's to use.
  copyNoteToSpace(noteId, targetSpaceId, folderId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const source = this.getNote(noteId);
      if (!source || source.deleted_at) return null;
      const space = this.getSpace(targetSpaceId);
      if (space?.kind !== "private") return null;
      if (folderId != null) {
        const folder = this._getFolderInAccountScope(folderId);
        if (!folder || folder.deleted_at || folder.space_id !== space.id) return null;
      }
      const accountId = this._accountIdForSpace(space.id);
      const copyId = this.db.transaction(() => {
        let targetFolderId = folderId;
        if (targetFolderId == null) {
          targetFolderId = this._privateDefaultFolderId(
            space.id,
            space.account_id,
            source.note_type === "meeting" ? "Meetings" : "Personal"
          );
        }
        const id = Number(
          this.db
            .prepare(
              `INSERT INTO notes (client_note_id, title, content, content_sync_operation,
                 enhanced_content, enhanced_content_sync_operation, enhancement_prompt,
                 enhancement_template_id, enhanced_at_content_hash, note_type, source_file,
                 audio_duration_seconds, transcript, participants, people_present, calendar_event_id,
                 diarization_enabled, expected_speaker_count, folder_id, space_id, account_id,
                 sync_status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
            )
            .run(
              randomUUID(),
              source.title,
              source.content,
              typedTextOperation(source.content),
              source.enhanced_content,
              typedTextOperation(source.enhanced_content),
              source.enhancement_prompt,
              source.enhancement_template_id,
              source.enhanced_at_content_hash,
              source.note_type,
              source.source_file,
              source.audio_duration_seconds,
              source.transcript,
              source.participants,
              source.people_present,
              source.calendar_event_id,
              source.diarization_enabled,
              source.expected_speaker_count,
              targetFolderId,
              space.id,
              accountId,
              source.created_at
            ).lastInsertRowid
        );
        this.db
          .prepare(
            `INSERT INTO speaker_mappings (note_id, speaker_id, profile_id, display_name)
             SELECT ?, speaker_id, profile_id, display_name FROM speaker_mappings WHERE note_id = ?`
          )
          .run(id, source.id);
        this.db
          .prepare(
            `INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding, embedding_version)
             SELECT ?, speaker_id, embedding, embedding_version FROM note_speaker_embeddings WHERE note_id = ?`
          )
          .run(id, source.id);
        // Voice evidence is not copied. The destination may capture again only
        // while its own audio still exists (#75).
        return id;
      })();
      return this.db.prepare("SELECT * FROM notes WHERE id = ?").get(copyId);
    } catch (error) {
      debugLogger.error("Error copying note", { error: error.message }, "notes");
      throw error;
    }
  }

  // At sign-in, what was written signed out goes to the account that signs
  // in, the rule #2924 uses for history and chats: only on a device no other
  // account has used. Anywhere else it stays in the stand-in, seen only signed
  // out. Unlinked folders go with their notes, as "Name (2)" on a collision.
  // Defaults and unclaimed cloud folders stay; their notes join the account's
  // own copy, without treating the notes as proof of the folder's cloud owner.
  // The sign-in claims that run first give the account signed-out chats;
  // those leave the stand-in on any device, following their folder, or to the
  // root when it stays. Running it again finds nothing left.
  claimSignedOutPrivateNotes() {
    const claimed = { notes: 0, folders: 0 };
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountId = this.activeAccountId;
      const standInId = accountId ? this._standInPrivateSpaceId() : null;
      if (standInId == null) return claimed;
      const claimsNotes = !this.hasOtherAccountRows();
      this.db.transaction(() => {
        const notesToClaim = this.db
          .prepare(
            `SELECT 1 FROM notes WHERE space_id = ? AND account_id IS NULL
               ${claimsNotes ? "" : "AND owner_user_id = ?"} LIMIT 1`
          )
          .get(...(claimsNotes ? [standInId] : [standInId, accountId]));
        const strayChats = this.db
          .prepare(
            `SELECT 1 FROM agent_conversations
             WHERE account_id = ? AND ((space_id = ? AND folder_id IS NULL)
               OR folder_id IN (SELECT id FROM folders WHERE space_id = ? AND deleted_at IS NULL))
             LIMIT 1`
          )
          .get(accountId, standInId, standInId);
        if (!notesToClaim && !strayChats) return;
        const homeId = this.getDefaultPrivateSpaceId();
        // Stand-in folders that stay, and the account's folder their rows joined.
        const joined = new Map();
        if (notesToClaim) {
          if (claimsNotes) {
            const moved = this._claimStandInNotes(standInId, homeId, accountId, joined);
            claimed.notes = moved.notes;
            claimed.folders = moved.folders;
          } else {
            claimed.notes = this._claimProvenStandInNotes(standInId, homeId, accountId);
          }
        }
        const moveFolderChats = this.db.prepare(
          "UPDATE agent_conversations SET space_id = ?, folder_id = ? WHERE account_id = ? AND folder_id = ?"
        );
        for (const [standInFolderId, homeFolderId] of joined) {
          moveFolderChats.run(homeId, homeFolderId, accountId, standInFolderId);
        }
        this.db
          .prepare(
            `UPDATE agent_conversations SET space_id = ?, folder_id = NULL
             WHERE account_id = ? AND ((space_id = ? AND folder_id IS NULL)
               OR folder_id IN (SELECT id FROM folders WHERE space_id = ? AND deleted_at IS NULL))`
          )
          .run(homeId, accountId, standInId, standInId);
      })();
      return claimed;
    } catch (error) {
      debugLogger.error(
        "Error claiming signed-out private notes",
        { error: error.message },
        "spaces"
      );
      throw error;
    }
  }

  // On a shared device only notes the cloud named this account as owner of leave
  // the stand-in; deleted ones go too, so their tombstones still sync.
  _claimProvenStandInNotes(standInId, homeId, accountId) {
    const ids = this.db
      .prepare(
        "SELECT id FROM notes WHERE space_id = ? AND account_id IS NULL AND owner_user_id = ?"
      )
      .all(standInId, accountId);
    const joined = new Map();
    for (const { id } of ids) this._placeStandInNote(id, homeId, accountId, joined);
    return ids.length;
  }

  // The notes half of claimSignedOutPrivateNotes. Moves are local: sync
  // state, updated_at and cloud ids stay.
  _claimStandInNotes(standInId, homeId, accountId, joined) {
    let notes = 0;
    let folders = 0;
    const claimNotesIn = this.db.prepare(
      `UPDATE notes SET space_id = ?, folder_id = ?, account_id = ?
       WHERE folder_id = ? AND space_id = ? AND account_id IS NULL`
    );
    const moveFolder = this.db.prepare(
      "UPDATE folders SET space_id = ?, account_id = ?, name = ? WHERE id = ?"
    );
    // A folder's deleted rows of the account's own (a held delete) go with it.
    const followFolder = this.db.prepare(
      "UPDATE notes SET space_id = ? WHERE folder_id = ? AND space_id = ? AND account_id = ?"
    );
    const followFolderChats = this.db.prepare(
      "UPDATE agent_conversations SET space_id = ? WHERE folder_id = ?"
    );
    const insertFolder = this.db.prepare(
      `INSERT INTO folders (name, is_default, sort_order, client_folder_id, sync_status, space_id, account_id)
       VALUES (?, ?, ?, ?, 'synced', ?, ?)`
    );
    const standInFolders = this.db
      .prepare(
        `SELECT * FROM folders f
         WHERE f.space_id = ? AND f.account_id IS NULL AND EXISTS (
           SELECT 1 FROM notes n
           WHERE n.folder_id = f.id AND n.space_id = ? AND n.account_id IS NULL
         )
         ORDER BY f.id`
      )
      .all(standInId, standInId);
    // The account's live folder in its home Private linked to the same cloud
    // folder (one a pull stored under a key of its own while the stand-in's
    // copy held the cloud key): the stand-in folder's rows join it, so two of
    // the account's folders never stand for one cloud folder.
    const linkedFolder = this.db.prepare(
      `SELECT id FROM folders WHERE space_id = ? AND cloud_id = ? AND deleted_at IS NULL
         AND (account_id IS NULL OR account_id IS ?) ORDER BY id LIMIT 1`
    );
    for (const folder of standInFolders) {
      const linked =
        folder.cloud_id == null
          ? null
          : (linkedFolder.get(homeId, folder.cloud_id, accountId)?.id ?? null);
      // A held cloud delete stays in the stand-in until its own account
      // settles it. Claiming its notes must not claim the folder's cloud id.
      if (folder.deleted_at && folder.cloud_id != null && linked == null) {
        notes += claimNotesIn.run(standInId, folder.id, accountId, folder.id, standInId).changes;
        continue;
      }
      if (linked != null || folder.is_default || folder.cloud_id != null) {
        const target =
          linked ??
          this._privateFolderNamed(homeId, accountId, folder.name) ??
          Number(
            insertFolder.run(
              folder.name,
              folder.is_default,
              folder.sort_order,
              randomUUID(),
              homeId,
              accountId
            ).lastInsertRowid
          );
        joined.set(folder.id, target);
        notes += claimNotesIn.run(homeId, target, accountId, folder.id, standInId).changes;
        continue;
      }
      // A deleted folder holds no name, and keeps its own for a rollback.
      const name = folder.deleted_at
        ? folder.name
        : this._uniqueFolderName(homeId, accountId, folder.name, folder.id);
      moveFolder.run(homeId, accountId, name, folder.id);
      notes += claimNotesIn.run(homeId, folder.id, accountId, folder.id, standInId).changes;
      followFolder.run(homeId, folder.id, standInId, accountId);
      followFolderChats.run(homeId, folder.id);
      folders += 1;
    }
    notes += this.db
      .prepare(
        `UPDATE notes SET space_id = ?, account_id = ?
         WHERE space_id = ? AND account_id IS NULL AND folder_id IS NULL`
      )
      .run(homeId, accountId, standInId).changes;
    return { notes, folders };
  }

  // Notes written signed out stay in the stand-in on a device other accounts
  // have used, since no account owns them. They are listed and moved to an
  // account's Private only while nothing has put them in a cloud (a cloud id,
  // another owner, a create that may have reached it).
  _deviceNotesApply() {
    return Boolean(
      this.activeAccountId && this.hasOtherAccountRows() && this._standInPrivateSpaceId() != null
    );
  }

  _deviceNoteEligibleSql(alias) {
    return `${alias}.space_id = (SELECT id FROM spaces WHERE kind = 'private' AND account_id IS NULL AND workspace_id IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 1)
      AND ${alias}.account_id IS NULL AND ${alias}.deleted_at IS NULL AND ${alias}.cloud_id IS NULL
      AND ${alias}.owner_user_id IS NULL AND ${alias}.cloud_create_attempted = 0
      AND ${alias}.cloud_create_pending IS NULL`;
  }

  getDeviceNotes() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._deviceNotesApply()) return { folders: [], notes: [] };
      const notes = this.db
        .prepare(
          `SELECT n.id, n.title, n.folder_id, n.created_at, n.updated_at, n.note_type FROM notes n
           WHERE ${this._deviceNoteEligibleSql("n")} ORDER BY n.updated_at DESC, n.id DESC`
        )
        .all();
      const folders = this.db
        .prepare(
          `SELECT f.id, f.name, f.is_default, COUNT(n.id) AS noteCount FROM folders f
           JOIN notes n ON n.folder_id = f.id AND ${this._deviceNoteEligibleSql("n")}
           WHERE f.deleted_at IS NULL GROUP BY f.id ORDER BY f.sort_order, f.id`
        )
        .all();
      return { folders, notes };
    } catch (error) {
      debugLogger.error("Error getting device notes", { error: error.message }, "notes");
      throw error;
    }
  }

  _standInOwnershipCandidateSql(alias) {
    return `${alias}.space_id = (SELECT id FROM spaces WHERE kind = 'private' AND account_id IS NULL AND workspace_id IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 1)
      AND ${alias}.account_id IS NULL AND ${alias}.cloud_id IS NOT NULL AND ${alias}.owner_user_id IS NULL`;
  }

  // Records the cloud's answer for a candidate: an owned note joins the
  // account's default Private (returned, for the windows to show it), any
  // other is not asked about again.
  resolveStandInOwnership(noteId, cloudId, owned) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._deviceNotesApply()) return { claimed: false };
      const accountId = this.activeAccountId;
      return this.db.transaction(() => {
        const candidate = this.db
          .prepare(
            `SELECT 1 FROM notes n WHERE n.id = ? AND n.cloud_id = ?
               AND ${this._standInOwnershipCandidateSql("n")}`
          )
          .get(noteId, cloudId);
        if (!candidate) return { claimed: false };
        if (!owned) {
          this.db
            .prepare(
              "INSERT OR IGNORE INTO stand_in_ownership_checks (note_id, account_id) VALUES (?, ?)"
            )
            .run(noteId, accountId);
          return { claimed: false };
        }
        this._placeStandInNote(noteId, this.getDefaultPrivateSpaceId(), accountId);
        this.db.prepare("UPDATE notes SET owner_user_id = ? WHERE id = ?").run(accountId, noteId);
        return {
          claimed: true,
          note: this.db.prepare("SELECT * FROM notes WHERE id = ?").get(noteId),
        };
      })();
    } catch (error) {
      debugLogger.error("Error resolving stand-in ownership", { error: error.message }, "notes");
      throw error;
    }
  }

  getDeviceNote(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._deviceNotesApply()) return null;
      return (
        this.db
          .prepare(`SELECT * FROM notes n WHERE n.id = ? AND ${this._deviceNoteEligibleSql("n")}`)
          .get(id) ?? null
      );
    } catch (error) {
      debugLogger.error("Error getting device note", { error: error.message }, "notes");
      throw error;
    }
  }

  // Moves eligible device notes (the named ones, or those in the named
  // folder) into the signed-in account's Private: all into `targetFolderId`
  // when given, which must be a live folder of one of the account's Private
  // spaces (else `code: "folder_unavailable"` and nothing moves), otherwise
  // each into its folder of the same name in the workspace's Private. Cloud
  // identity and sync state stay as they are, so each note is queued by the
  // sync it was already in.
  moveDeviceNotesToPrivate({ noteIds, folderId, workspaceId = null, targetFolderId = null } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const requested = noteIds ? new Set(noteIds) : null;
      if (!this._deviceNotesApply()) return { moved: [], skipped: requested?.size ?? 0 };
      const accountId = this.activeAccountId;
      const filters = [];
      const params = [];
      if (requested) {
        filters.push("n.id IN (SELECT value FROM json_each(?))");
        params.push(JSON.stringify([...requested]));
      }
      if (folderId != null) {
        filters.push("n.folder_id = ?");
        params.push(folderId);
      }
      const moved = this.db.transaction(() => {
        const target =
          targetFolderId == null
            ? null
            : this.db
                .prepare(
                  `SELECT f.id, f.space_id FROM folders f JOIN spaces s ON s.id = f.space_id
                   WHERE f.id = ? AND f.deleted_at IS NULL AND s.deleted_at IS NULL
                     AND s.kind = 'private' AND s.account_id = ?`
                )
                .get(targetFolderId, accountId);
        if (targetFolderId != null && !target) return null;
        const ids = this.db
          .prepare(
            `SELECT n.id FROM notes n WHERE ${[this._deviceNoteEligibleSql("n"), ...filters].join(" AND ")} ORDER BY n.id`
          )
          .all(...params)
          .map((row) => row.id);
        const idList = JSON.stringify(ids);
        if (target) {
          this.db
            .prepare(
              `UPDATE notes SET space_id = ?, folder_id = ?, account_id = ?
               WHERE id IN (SELECT value FROM json_each(?))`
            )
            .run(target.space_id, target.id, accountId, idList);
        } else {
          const targetSpaceId = this._forkPrivateSpaceId(workspaceId, accountId);
          const joined = new Map();
          for (const id of ids) this._placeStandInNote(id, targetSpaceId, accountId, joined);
        }
        return this.db
          .prepare("SELECT * FROM notes WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id")
          .all(idList);
      })();
      if (!moved) {
        return { moved: [], skipped: requested?.size ?? 0, code: "folder_unavailable" };
      }
      return { moved, skipped: requested ? requested.size - moved.length : 0 };
    } catch (error) {
      debugLogger.error("Error moving device notes", { error: error.message }, "notes");
      throw error;
    }
  }

  // Files a stand-in note in the account's Private space, in its folder of
  // the same name (made with the stand-in folder's settings, under a free
  // name, when the account has none); a root note, or one whose stand-in
  // folder is deleted, stays at the root. A deleted note only joins a folder
  // that exists, since a tombstone never makes one. The stand-in's folders
  // stay where they are, since signed-out notes may still use them. Callers
  // check eligibility. A caller placing several notes passes `joined`, so
  // notes of one stand-in folder share one target even while a namesake's
  // delete is pending (its name is taken, but it is not found live).
  _placeStandInNote(noteId, targetSpaceId, accountId, joined = new Map()) {
    const source = this.db
      .prepare(
        `SELECT n.deleted_at AS note_deleted_at, f.id AS folder_id, f.name, f.is_default, f.sort_order FROM notes n
         LEFT JOIN folders f ON f.id = n.folder_id AND f.deleted_at IS NULL WHERE n.id = ?`
      )
      .get(noteId);
    const existingFolderId =
      source?.name != null
        ? (joined.get(source.folder_id) ??
          this._privateFolderNamed(targetSpaceId, accountId, source.name))
        : null;
    const targetFolderId =
      existingFolderId ??
      (source?.name != null && !source.note_deleted_at
        ? Number(
            this.db
              .prepare(
                `INSERT INTO folders (name, is_default, sort_order, client_folder_id, sync_status, space_id, account_id)
                 VALUES (?, ?, ?, ?, 'synced', ?, ?)`
              )
              .run(
                this._uniqueFolderName(targetSpaceId, accountId, source.name),
                source.is_default,
                source.sort_order,
                randomUUID(),
                targetSpaceId,
                accountId
              ).lastInsertRowid
          )
        : null);
    if (targetFolderId != null && source?.folder_id != null) {
      joined.set(source.folder_id, targetFolderId);
    }
    this.db
      .prepare("UPDATE notes SET space_id = ?, folder_id = ?, account_id = ? WHERE id = ?")
      .run(targetSpaceId, targetFolderId, accountId, noteId);
  }

  // The private row with no account and no workspace: what a signed-out user
  // sees, and the row every account's notes shared before user_version 6.
  _standInPrivateSpaceId() {
    return (
      this.db
        .prepare(
          `SELECT id FROM spaces
           WHERE kind = 'private' AND account_id IS NULL AND workspace_id IS NULL
             AND deleted_at IS NULL
           ORDER BY id LIMIT 1`
        )
        .get()?.id ?? null
    );
  }

  // Gives each account with rows in the stand-in its own pending private row
  // (no workspace yet) and moves its notes, folders and root chats there; the
  // stand-in keeps the rows with no account. One transaction, the version
  // included: a launch cut short leaves the old shape and the next one starts
  // over.
  _splitPrivateSpaceByAccount() {
    this.db.transaction(() => {
      const standInId = this._standInPrivateSpaceId();
      const accounts =
        standInId == null
          ? []
          : this.db
              .prepare(
                `SELECT account_id FROM notes WHERE space_id = ? AND account_id IS NOT NULL
                 UNION SELECT account_id FROM folders WHERE space_id = ? AND account_id IS NOT NULL
                 UNION SELECT account_id FROM agent_conversations
                   WHERE account_id IS NOT NULL AND ${SPACE_CONTAINER_CONVERSATION_FILTER}
                 ORDER BY account_id`
              )
              .all(standInId, standInId, standInId, standInId)
              .map((row) => row.account_id);
      if (accounts.length > 0) this._moveAccountsOutOfStandIn(standInId, accounts);
      this.db.pragma("user_version = 6");
    })();
  }

  // A move, not an edit: sync state, updated_at and cloud ids stay as they
  // are, so nothing is pushed or retracted. A folder goes whole, ids and all,
  // to the account that owns it, or that has every note and chat in it. A
  // folder several owners use stays, and every other owner of rows in it gets
  // a folder of the same name in its own row, so a note's folder is always in
  // the note's space. Empty folders (the seeded defaults among them) stay.
  _moveAccountsOutOfStandIn(standInId, accounts) {
    const findHome = this.db.prepare(
      "SELECT id FROM spaces WHERE kind = 'private' AND account_id = ? AND workspace_id IS NULL AND deleted_at IS NULL"
    );
    const insertHome = this.db.prepare(
      "INSERT INTO spaces (client_space_id, kind, name, sort_order, sync_status, account_id) VALUES (?, 'private', 'Personal', 0, 'synced', ?)"
    );
    const homes = new Map();
    for (const accountId of accounts) {
      const existing = findHome.get(accountId)?.id;
      homes.set(
        accountId,
        existing ?? Number(insertHome.run(randomUUID(), accountId).lastInsertRowid)
      );
    }
    const homeOf = (accountId) => (accountId == null ? standInId : homes.get(accountId));

    // A chat from before attribution names no owner yet: it reads as
    // unattributed until the sign-in claim, which runs after this launch's
    // migration. It follows its folder rather than splitting it.
    const rowOwners = this.db.prepare(
      `SELECT account_id FROM notes WHERE folder_id = ? AND space_id = ?
       UNION SELECT account_id FROM agent_conversations
         WHERE folder_id = ? AND NOT (account_id IS NULL AND legacy_unattributed != 0)`
    );
    const plans = this.db
      .prepare("SELECT * FROM folders WHERE space_id = ? ORDER BY id")
      .all(standInId)
      .map((folder) => {
        const owners = rowOwners.all(folder.id, standInId, folder.id).map((row) => row.account_id);
        const soleOwner = owners.length === 1 ? owners[0] : null;
        // A cloud folder can belong to a different account than every note
        // stored under it locally; only that account's folder list proves it.
        const ownerId = folder.account_id ?? (folder.cloud_id == null ? soleOwner : null);
        return { folder, owners, ownerId };
      });

    const liveFolderNamed = this.db.prepare(
      "SELECT id FROM folders WHERE space_id = ? AND account_id IS ? AND name = ? AND deleted_at IS NULL"
    );
    const moveFolder = this.db.prepare(
      "UPDATE folders SET space_id = ?, account_id = ? WHERE id = ?"
    );
    const moveWhole = (plan) => {
      const home = homeOf(plan.ownerId);
      // The account already has a live folder of that name there: rather than
      // break the name index, its rows join that folder below.
      if (!plan.folder.deleted_at && liveFolderNamed.get(home, plan.ownerId, plan.folder.name)) {
        plan.ownerId = null;
        return;
      }
      moveFolder.run(home, plan.ownerId, plan.folder.id);
    };
    // A deleted folder waits for its server delete with every row it holds,
    // so one that others still use is left as it is.
    const wholeMoves = plans.filter(
      (plan) =>
        plan.ownerId != null &&
        (!plan.folder.deleted_at || plan.owners.every((owner) => owner === plan.ownerId))
    );
    // Owned folders first, so adopting a folder never takes a name one holds.
    for (const plan of wholeMoves) if (plan.folder.account_id != null) moveWhole(plan);
    for (const plan of wholeMoves) if (plan.folder.account_id == null) moveWhole(plan);

    const insertFolder = this.db.prepare(
      "INSERT INTO folders (name, is_default, sort_order, client_folder_id, sync_status, space_id, account_id) VALUES (?, ?, ?, ?, 'synced', ?, ?)"
    );
    const repointNotes = this.db.prepare(
      "UPDATE notes SET folder_id = ? WHERE folder_id = ? AND space_id = ? AND account_id IS ?"
    );
    const repointChats = this.db.prepare(
      "UPDATE agent_conversations SET folder_id = ?, space_id = ? WHERE folder_id = ? AND account_id IS ?"
    );
    for (const { folder, owners, ownerId } of plans) {
      if (folder.deleted_at) continue;
      for (const owner of owners) {
        if (owner === ownerId) continue;
        const home = homeOf(owner);
        const target =
          liveFolderNamed.get(home, owner, folder.name)?.id ??
          Number(
            insertFolder.run(
              folder.name,
              folder.is_default,
              folder.sort_order,
              randomUUID(),
              home,
              owner
            ).lastInsertRowid
          );
        repointNotes.run(target, folder.id, standInId, owner);
        repointChats.run(target, home, folder.id, owner);
      }
    }

    const moveNotes = this.db.prepare(
      `UPDATE notes SET space_id = ?
       WHERE space_id = ? AND account_id = ?
         AND (folder_id IS NULL OR folder_id IN (SELECT id FROM folders WHERE space_id = ?))`
    );
    const moveRootChats = this.db.prepare(
      "UPDATE agent_conversations SET space_id = ? WHERE space_id = ? AND folder_id IS NULL AND account_id = ?"
    );
    // A folder's chats follow it, as in moveFolderToSpace.
    const followFolders = this.db.prepare(
      `UPDATE agent_conversations
       SET space_id = (SELECT space_id FROM folders WHERE folders.id = agent_conversations.folder_id)
       WHERE folder_id IN (SELECT id FROM folders WHERE space_id = ?)`
    );
    for (const [accountId, homeId] of homes) {
      moveNotes.run(homeId, standInId, accountId, homeId);
      moveRootChats.run(homeId, standInId, accountId);
      followFolders.run(homeId);
    }
  }

  // Parses the teams and capabilities JSON mirrors so renderer consumers only
  // ever see an array and an object-or-null.
  _spaceRow(row) {
    if (!row) return row;
    let teams = [];
    if (row.teams) {
      try {
        teams = JSON.parse(row.teams);
      } catch {
        teams = [];
      }
    }
    let capabilities = null;
    if (row.capabilities) {
      try {
        const parsed = JSON.parse(row.capabilities);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          capabilities = parsed;
        }
      } catch {
        capabilities = null;
      }
    }
    return { ...row, teams, capabilities };
  }

  // Every live space and folder on the device, whichever account holds it: a
  // directory's name can't depend on who is signed in right now.
  getMirrorContainers() {
    if (!this.db) throw new Error("Database not initialized");
    const workspaceNames = {};
    for (const row of this.db.prepare("SELECT workspace_id, name FROM workspace_names").all()) {
      workspaceNames[row.workspace_id] = row.name;
    }
    return {
      spaces: this.db
        .prepare("SELECT id, kind, name, workspace_id FROM spaces WHERE deleted_at IS NULL")
        .all(),
      folders: this.db
        .prepare(
          "SELECT id, name, space_id, account_id, parent_folder_id FROM folders WHERE deleted_at IS NULL"
        )
        .all(),
      workspaceNames,
    };
  }

  // Returns how many names changed.
  setWorkspaceNames(workspaces) {
    if (!this.db) throw new Error("Database not initialized");
    const upsert = this.db.prepare(
      `INSERT INTO workspace_names (workspace_id, name) VALUES (?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET name = excluded.name
       WHERE name IS NOT excluded.name`
    );
    return this.db.transaction(() =>
      workspaces.reduce((changed, { id, name }) => changed + upsert.run(id, name).changes, 0)
    )();
  }

  // ownerId is a note's id, or a folder's for a directory.
  getMirrorFiles(basePath, ownerId = undefined) {
    if (!this.db) throw new Error("Database not initialized");
    const columns =
      "rel_path AS relPath, owner_id AS ownerId, kind, content_hash AS hash FROM note_mirror_files";
    return ownerId === undefined
      ? this.db.prepare(`SELECT ${columns} WHERE base_path = ?`).all(basePath)
      : this.db
          .prepare(`SELECT ${columns} WHERE base_path = ? AND owner_id = ?`)
          .all(basePath, ownerId);
  }

  recordMirrorFile(basePath, { relPath, ownerId, kind, hash }) {
    if (!this.db) throw new Error("Database not initialized");
    this.db
      .prepare(
        `INSERT INTO note_mirror_files (base_path, rel_path, owner_id, kind, content_hash)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(base_path, rel_path) DO UPDATE SET
           owner_id = excluded.owner_id, kind = excluded.kind, content_hash = excluded.content_hash`
      )
      .run(basePath, relPath, ownerId ?? null, kind, hash ?? null);
  }

  forgetMirrorFile(basePath, relPath) {
    if (!this.db) throw new Error("Database not initialized");
    this.db
      .prepare("DELETE FROM note_mirror_files WHERE base_path = ? AND rel_path = ?")
      .run(basePath, relPath);
  }

  // Any account's: only a note gone from the database entirely loses its files.
  getExistingNoteIds(noteIds) {
    if (!this.db) throw new Error("Database not initialized");
    return this.db
      .prepare("SELECT id FROM notes WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(noteIds))
      .map((row) => row.id);
  }

  // What the mirror needs to see whether a note's files are where they belong,
  // without loading every note's content and transcript.
  getMirrorNoteSummaries() {
    if (!this.db) throw new Error("Database not initialized");
    const accountScope = this._accountScopeCondition("notes");
    // SQLite trims only spaces by default; match the mirror's String.trim().
    const trimCharacters =
      "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
    return this.db
      .prepare(
        `SELECT id, title, folder_id, space_id,
           CASE WHEN json_valid(transcript) AND json_type(transcript) = 'array'
             AND json_array_length(transcript) > 0 THEN 1 ELSE 0 END AS has_transcript,
           CASE WHEN note_type = 'upload'
             AND trim(COALESCE(content, ''), ?) = ''
             AND trim(COALESCE(enhanced_content, ''), ?) = ''
             AND EXISTS (
               SELECT 1 FROM json_each(
                 CASE WHEN json_valid(transcript) AND json_type(transcript) = 'array'
                   THEN transcript ELSE '[]' END
               ) AS segment
               WHERE CASE WHEN segment.type = 'object' THEN
                 json_type(segment.value, '$.text') = 'text'
                 AND trim(json_extract(segment.value, '$.text'), ?) <> ''
                 ELSE 0 END
             ) THEN 1 ELSE 0 END AS is_transcript_only_upload
         FROM notes WHERE deleted_at IS NULL AND ${accountScope.sql}`
      )
      .all(trimCharacters, trimCharacters, trimCharacters, ...accountScope.params);
  }

  // Deleted notes included, since the mirror removes their files. Another
  // account's notes aren't returned, so their files are left alone.
  getNotesForMirror(noteIds) {
    if (!this.db) throw new Error("Database not initialized");
    const accountScope = this._accountScopeCondition("notes");
    return this.db
      .prepare(
        `SELECT * FROM notes
         WHERE id IN (SELECT value FROM json_each(?)) AND ${accountScope.sql}`
      )
      .all(JSON.stringify(noteIds), ...accountScope.params);
  }

  // Soft-deleted folders can still contain files from before an upgrade.
  getLegacyMirrorFolderNames() {
    if (!this.db) throw new Error("Database not initialized");
    return this.db.prepare("SELECT DISTINCT name FROM folders").pluck().all();
  }

  // Snapshot only affected, authorized rows while hard deletes still have bodies.
  getNotesForMirrorDeletion(filter) {
    if (!this.db) throw new Error("Database not initialized");
    const field = ["folder_id", "space_id", "account_id"].find((key) => key in filter);
    if (!field) throw new Error("Missing note deletion scope");
    const accountScope = this._accountScopeCondition("notes");
    return this.db
      .prepare(`SELECT notes.* FROM notes WHERE notes.${field} = ? AND ${accountScope.sql}`)
      .all(filter[field], ...accountScope.params);
  }

  getSpaces() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // The active workspace's Private always exists and comes first, so a
      // caller taking the first private space gets that one.
      const activePrivateId = this.getPrivateSpaceId();
      const privateScope = this._visiblePrivateSpaceCondition("spaces");
      return this.db
        .prepare(
          `SELECT * FROM spaces
           WHERE deleted_at IS NULL
             AND ((kind = 'private' AND ${privateScope.sql}) OR (kind != 'private' AND EXISTS (
               SELECT 1 FROM space_accounts
               WHERE space_accounts.space_id = spaces.id
                 AND space_accounts.account_id = ?
             )))
           ORDER BY CASE WHEN id = ? THEN 0 WHEN kind = 'private' THEN 1 ELSE 2 END,
             sort_order ASC, name ASC, id ASC`
        )
        .all(...privateScope.params, this.activeAccountId, activePrivateId)
        .map((row) => this._spaceRow(row));
    } catch (error) {
      debugLogger.error("Error getting spaces", { error: error.message }, "spaces");
      throw error;
    }
  }

  getSpace(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const privateScope = this._visiblePrivateSpaceCondition("spaces");
      const row = this.db
        .prepare(
          `SELECT * FROM spaces
           WHERE id = ? AND deleted_at IS NULL
             AND ((kind = 'private' AND ${privateScope.sql}) OR (kind != 'private' AND EXISTS (
               SELECT 1 FROM space_accounts
               WHERE space_accounts.space_id = spaces.id
                 AND space_accounts.account_id = ?
             )))`
        )
        .get(id, ...privateScope.params, this.activeAccountId);
      return row ? this._spaceRow(row) : null;
    } catch (error) {
      debugLogger.error("Error getting space", { error: error.message }, "spaces");
      throw error;
    }
  }

  updateSpace(id, { name, emoji } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const space = this.getSpace(id);
      if (!space) return { success: false, error: "Space not found" };
      const fields = [];
      const values = [];
      if (name !== undefined) {
        if (space.kind === "private") {
          return { success: false, error: "Cannot rename the private space" };
        }
        const trimmed = (name || "").trim();
        if (!trimmed) return { success: false, error: "Space name is required" };
        fields.push("name = ?");
        values.push(trimmed);
      }
      if (emoji !== undefined) {
        fields.push("emoji = ?");
        values.push(emoji);
      }
      if (fields.length === 0) return { success: false };
      fields.push("sync_status = 'pending'", "updated_at = datetime('now')");
      values.push(id);
      this.db.prepare(`UPDATE spaces SET ${fields.join(", ")} WHERE id = ?`).run(...values);
      const updated = this._spaceRow(this.db.prepare("SELECT * FROM spaces WHERE id = ?").get(id));
      return { success: true, space: updated };
    } catch (error) {
      debugLogger.error("Error updating space", { error: error.message }, "spaces");
      throw error;
    }
  }

  _hasVoiceEvidenceTable() {
    return !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'voice_evidence'")
      .get();
  }

  _deleteSpeakerRowsForNotes(noteIdSubquery, param) {
    this.db.prepare(`DELETE FROM speaker_mappings WHERE note_id IN (${noteIdSubquery})`).run(param);
    this.db
      .prepare(`DELETE FROM note_speaker_embeddings WHERE note_id IN (${noteIdSubquery})`)
      .run(param);
    if (this._hasVoiceEvidenceTable()) {
      this.db.prepare(`DELETE FROM voice_evidence WHERE note_id IN (${noteIdSubquery})`).run(param);
    }
  }

  // Conversations whose note or container is being removed must not survive
  // as global chats. Synced rows tombstone (like deleteAgentConversation) so
  // the next push retires the cloud copy; a hard local delete would let the
  // next pull resurrect the conversation. Irreversible purge/revocation
  // callers also scrub their messages, while an optimistic ordinary delete
  // retains synced messages until the server accepts it. A row whose create
  // request may have reached the server tombstones too, so its late receipt
  // links it to a cloud delete. Rows no create request has carried
  // hard-delete: there is no server row to retire, and a bare tombstone would
  // linger forever.
  _retireConversationsWhere(
    filter,
    params,
    { scrubSyncedMessages = false, syncedTombstoneStatus = "pending" } = {}
  ) {
    const neverSent = `cloud_id IS NULL AND cloud_create_attempted = 0 AND (${filter})`;
    const messageFilter = scrubSyncedMessages ? filter : neverSent;
    this.db
      .prepare(
        `DELETE FROM agent_messages WHERE conversation_id IN (SELECT id FROM agent_conversations WHERE ${messageFilter})`
      )
      .run(...params);
    this.db.prepare(`DELETE FROM agent_conversations WHERE ${neverSent}`).run(...params);
    this.db
      .prepare(
        `UPDATE agent_conversations SET deleted_at = datetime('now'), sync_status = ?, updated_at = datetime('now') WHERE (cloud_id IS NOT NULL OR cloud_create_attempted = 1) AND deleted_at IS NULL AND (${filter})`
      )
      .run(syncedTombstoneStatus, ...params);
  }

  // Account transitions are a local privacy boundary, not a cloud mutation:
  // no old-account conversation row (including a pending cloud tombstone)
  // may remain for the next account to see or push.
  _hardDeleteConversationsWhere(filter, params) {
    this.db
      .prepare(
        `DELETE FROM agent_messages WHERE conversation_id IN (SELECT id FROM agent_conversations WHERE ${filter})`
      )
      .run(...params);
    this.db.prepare(`DELETE FROM agent_conversations WHERE ${filter}`).run(...params);
  }

  purgeSpace(localSpaceId, options = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const mode = options?.mode ?? "preserve-dirty";
      if (mode !== "preserve-dirty" && mode !== "destructive") {
        return { success: false, error: "Invalid purge mode" };
      }
      const destructive = mode === "destructive";
      const space = this.getSpace(localSpaceId);
      if (!space) return { success: false, error: "Space not found" };
      if (space.kind === "private") {
        return { success: false, error: "Cannot purge the private space" };
      }
      if (this._releaseActiveSpaceMembershipIfShared(localSpaceId)) {
        return {
          success: true,
          noteIds: [],
          spaceId: localSpaceId,
          relocatedNotes: [],
          relocatedCount: 0,
          relocatedTitles: [],
          preservedForOtherAccounts: true,
        };
      }
      if (!destructive) {
        // Space revocation supersedes any unresolved folder delete. Recover
        // the held rows first so dirty/local-only children are classified by
        // their real pre-delete state and can still relocate to Personal.
        const heldFolderIds = this.db
          .prepare(
            `SELECT DISTINCT r.folder_id
             FROM optimistic_folder_delete_rows r
             JOIN folders f ON f.id = r.folder_id
             WHERE r.entity_type = 'folder' AND f.space_id = ?`
          )
          .all(localSpaceId)
          .map((row) => row.folder_id);
        for (const folderId of heldFolderIds) {
          // Restoring a parent restores the unsynced subfolders it held.
          if (!this._isFolderDeleteHeld(folderId)) continue;
          const rollback = this.restoreFolderAfterDeniedDelete(folderId);
          if (!rollback.success) return rollback;
        }
      }
      const { noteIds, relocatedNotes } = this.db.transaction(() => {
        // Dirty or never-synced notes are the only surviving content (plan
        // §7.2): they move to the root of the
        // account's Private for the teamspace's workspace with forked
        // identities — the server row (if any) stays the team's, and the forks
        // follow personal Backup consent.
        let relocated = [];
        if (!destructive) {
          const preservedIds = this.db
            .prepare(`SELECT id FROM notes WHERE space_id = ? AND ${NOTE_HAS_UNSENT_WORK}`)
            .all(localSpaceId)
            .map((row) => row.id);
          if (preservedIds.length > 0) {
            // A note chat follows the dirty note fork into Personal; the fork
            // clears any redundant team-container scope so the container
            // cleanup below cannot retire a conversation whose note survived.
            relocated = this._forkNotesToPrivateSpace(
              preservedIds,
              this._forkPrivateSpaceId(space.workspace_id)
            );
          }
        }
        const ids = this.db
          .prepare("SELECT id FROM notes WHERE space_id = ?")
          .all(localSpaceId)
          .map((row) => row.id);
        // Note chats normally carry only note_id, so container cleanup alone
        // cannot see them. Retire them while the doomed note rows still
        // identify the space; relocated dirty-note chats were moved above.
        if (destructive) {
          // Account-boundary cleanup must leave neither visible chats nor
          // cloud-delete tombstones. Match note-only chats and both kinds of
          // container scope before deleting their parent rows.
          this._hardDeleteConversationsWhere(
            `note_id IN (SELECT id FROM notes WHERE space_id = ?)
             OR ${SPACE_CONTAINER_CONVERSATION_FILTER}`,
            [localSpaceId, localSpaceId, localSpaceId]
          );
          this.db
            .prepare(
              `DELETE FROM optimistic_folder_delete_rows
               WHERE folder_id IN (SELECT id FROM folders WHERE space_id = ?)`
            )
            .run(localSpaceId);
        } else {
          this._retireConversationsWhere(
            "note_id IN (SELECT id FROM notes WHERE space_id = ?)",
            [localSpaceId],
            { scrubSyncedMessages: true }
          );
        }
        this._deleteSpeakerRowsForNotes("SELECT id FROM notes WHERE space_id = ?", localSpaceId);
        this.db.prepare("DELETE FROM notes WHERE space_id = ?").run(localSpaceId);
        // Deleted-note tombstones in other spaces can still reference folders
        // in this space (folder moved across spaces after the delete); clear
        // the refs or the folder delete below aborts on the FK.
        this.db
          .prepare(
            "UPDATE notes SET folder_id = NULL WHERE space_id != ? AND folder_id IN (SELECT id FROM folders WHERE space_id = ?)"
          )
          .run(localSpaceId, localSpaceId);
        if (!destructive) {
          this._retireConversationsWhere(
            SPACE_CONTAINER_CONVERSATION_FILTER,
            [localSpaceId, localSpaceId],
            { scrubSyncedMessages: true }
          );
        }
        this.db.prepare("DELETE FROM folders WHERE space_id = ?").run(localSpaceId);
        this.db.prepare("DELETE FROM spaces WHERE id = ?").run(localSpaceId);
        return { noteIds: ids, relocatedNotes: relocated };
      })();
      return {
        success: true,
        noteIds,
        spaceId: localSpaceId,
        relocatedNotes,
        relocatedCount: relocatedNotes.length,
        relocatedTitles: relocatedNotes.slice(0, 3).map((note) => note.title),
      };
    } catch (error) {
      debugLogger.error("Error purging space", { error: error.message }, "spaces");
      throw error;
    }
  }

  // Built-ins keep their stable editor key in every account. The stored UUID
  // of an account copy is local; sync uses the library-scoped built-in key.
  _ensureAccountActions(accountId) {
    if (!accountId) return;
    require("./sync/journal").withOrigin(this.db, "maintenance", () => {
      const existing = new Set(
        this.db
          .prepare("SELECT translation_key FROM actions WHERE is_builtin AND account_id=?")
          .all(accountId)
          .map((row) => row.translation_key)
      );
      const insert = this.db.prepare(
        "INSERT INTO actions(name,description,prompt,sections,icon,sort_order,kind,output,is_builtin,translation_key,client_id,account_id) VALUES (?,?,?,?,?,?,?,?,1,?,?,?)"
      );
      for (const action of BUILTIN_ACTIONS) {
        if (!existing.has(action.translationKey))
          insert.run(
            action.name,
            action.description,
            action.prompt,
            action.sections ? JSON.stringify(action.sections) : null,
            action.icon,
            action.sortOrder,
            action.kind,
            action.output,
            action.translationKey,
            randomUUID(),
            accountId
          );
      }
    });
  }

  getActions() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountId = this._visibleAccountId();
      this._ensureAccountActions(accountId);
      return this.db
        .prepare(
          "SELECT * FROM actions WHERE account_id IS ? OR (account_id IS NULL AND is_builtin=0) ORDER BY sort_order ASC, created_at ASC"
        )
        .all(accountId)
        .map(toActionItem);
    } catch (error) {
      debugLogger.error("Error getting actions", { error: error.message }, "notes");
      throw error;
    }
  }

  getAction(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return toActionItem(
        this.db
          .prepare(
            "SELECT * FROM actions WHERE id = ? AND (account_id IS ? OR (account_id IS NULL AND is_builtin=0))"
          )
          .get(id, this._visibleAccountId())
      );
    } catch (error) {
      debugLogger.error("Error getting action", { error: error.message }, "notes");
      throw error;
    }
  }

  createAction(
    name,
    description,
    prompt,
    icon = "sparkles",
    { kind = "template", sections, output } = {}
  ) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (kind !== "template" && kind !== "action") {
        return { success: false, error: "Unknown action kind" };
      }
      const fields = resolveActionFields(kind, { name, description, prompt, sections, output });
      if (fields.error) return { success: false, error: fields.error };
      const maxOrder = this.db.prepare("SELECT MAX(sort_order) as max_order FROM actions").get();
      const sortOrder = (maxOrder?.max_order ?? 0) + 1;
      const result = this.db
        .prepare(
          "INSERT INTO actions (name, description, prompt, icon, sort_order, client_id, kind, sections, output, account_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(
          fields.name,
          fields.description,
          fields.prompt,
          icon || "sparkles",
          sortOrder,
          randomUUID(),
          kind,
          fields.sections,
          fields.output,
          this.activeAccountId
        );
      const action = toActionItem(
        this.db.prepare("SELECT * FROM actions WHERE id = ?").get(result.lastInsertRowid)
      );
      return { success: true, action };
    } catch (error) {
      debugLogger.error("Error creating action", { error: error.message }, "notes");
      throw error;
    }
  }

  // A row's kind and client id never change; every other field is replaced by
  // the update or kept, then validated as a whole.
  updateAction(id, updates) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const current = this.getAction(id);
      if (!current) return { success: false, error: "Action not found" };
      const merged = { ...current };
      for (const key of [
        "name",
        "description",
        "prompt",
        "icon",
        "sort_order",
        "sections",
        "output",
      ]) {
        if (updates[key] !== undefined) merged[key] = updates[key];
      }
      const fields = resolveActionFields(current.kind, merged);
      if (fields.error) return { success: false, error: fields.error };
      this.db
        .prepare(
          `UPDATE actions SET name=@name,description=@description,prompt=@prompt,icon=@icon,sort_order=@sortOrder,
            sections=@sections,output=@output,builtin_edited=is_builtin,updated_at=CURRENT_TIMESTAMP WHERE id=@id AND
            (name IS NOT @name OR description IS NOT @description OR prompt IS NOT @prompt OR icon IS NOT @icon
            OR sort_order IS NOT @sortOrder OR sections IS NOT @sections OR output IS NOT @output)`
        )
        .run({ ...fields, icon: merged.icon, sortOrder: merged.sort_order, id });
      return { success: true, action: this.getAction(id) };
    } catch (error) {
      debugLogger.error("Error updating action", { error: error.message }, "notes");
      throw error;
    }
  }

  deleteAction(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const action = this.getAction(id);
      if (!action) return { success: false, error: "Action not found" };
      if (action.is_builtin) return { success: false, error: "Cannot delete built-in actions" };
      this.db.prepare("DELETE FROM actions WHERE id = ?").run(id);
      return { success: true, id };
    } catch (error) {
      debugLogger.error("Error deleting action", { error: error.message }, "notes");
      throw error;
    }
  }

  deleteNote(id) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const accountScope = this._accountScopeCondition("notes");
      const note = this.db
        .prepare(
          `SELECT cloud_id, cloud_create_attempted FROM notes
           WHERE id = ? AND deleted_at IS NULL AND ${accountScope.sql}`
        )
        .get(id, ...accountScope.params);
      // No create request has carried this note, so the server cannot hold it:
      // it leaves the device now, with its chats and speaker rows. Any other
      // note stays a tombstone until its cloud delete lands or a late create
      // receipt links it.
      if (note && !note.cloud_id && !note.cloud_create_attempted) return this._hardDeleteNote(id);
      // A new delete holds nothing written after it yet (restore_pending).
      const stmt = this.db.prepare(
        `UPDATE notes
         SET deleted_at = datetime('now'), sync_status = 'pending', updated_at = datetime('now'),
             restore_pending = 0
         WHERE id = ? AND deleted_at IS NULL AND ${accountScope.sql}`
      );
      const result = stmt.run(id, ...accountScope.params);
      return { success: result.changes > 0, id };
    } catch (error) {
      debugLogger.error("Error deleting note", { error: error.message }, "notes");
      throw error;
    }
  }

  _upgradeChatMessages() {
    const version = this.db.pragma("user_version", { simple: true });
    if (version >= 6 && version < 8) {
      this.db.transaction(() => {
        const columns = this.db.pragma("table_info(agent_messages)");
        for (const name of ["client_message_id", "turn_client_id", "predecessor_client_id"])
          if (!columns.some((column) => column.name === name))
            this.db.exec(`ALTER TABLE agent_messages ADD COLUMN ${name} TEXT`);
        const update = this.db.prepare(
          `UPDATE agent_messages SET client_message_id=@client_message_id,turn_client_id=@turn_client_id,
           predecessor_client_id=@predecessor_client_id WHERE id=@id`
        );
        let previous;
        for (const row of this.db
          .prepare(
            "SELECT id,conversation_id,role,client_message_id,turn_client_id FROM agent_messages ORDER BY conversation_id,id"
          )
          .all()) {
          if (previous?.conversation_id !== row.conversation_id) previous = null;
          if (!row.client_message_id) {
            Object.assign(row, nextMessage(row.role, previous));
            update.run(row);
          }
          previous = row;
        }
        this.db.exec(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_messages_client ON agent_messages(client_message_id)"
        );
        this.db.pragma("user_version = 8");
      })();
    }
    this.hasMessageIds = version >= 6;
  }

  // People are account-scoped like dictionary words: a row names the account
  // that wrote it, and a row with no account (seeded from older profiles, or
  // written signed out) stays visible. Email is not unique. Voice samples are
  // not stored here.
  _ensurePeopleSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS people (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        account_id TEXT,
        legacy_profile_id INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        deleted_at TEXT
      )
    `);
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_people_legacy_profile ON people(legacy_profile_id) WHERE legacy_profile_id IS NOT NULL"
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_people_account_id ON people(account_id)");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS person_invite_contacts (
        person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        first_seen DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_seen DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (person_id, email)
      )
    `);
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_person_invite_contacts_email ON person_invite_contacts(email)"
    );
  }

  // One person per existing speaker profile. Shared emails stay shared.
  // Embeddings are left on speaker_profiles. A room address does not become
  // a person. Runs once, with the version bump, so a failed v6 split cannot
  // skip it by jumping the version.
  // Seeded rows have account_id NULL until a single device account claims them.
  // The people sync adapter publishes rows whose account matches the library.
  _seedPeopleFromProfiles() {
    const profiles = this.db.prepare("SELECT id, display_name, email FROM speaker_profiles").all();
    const insertPerson = this.db.prepare(
      `INSERT INTO people (id, display_name, account_id, legacy_profile_id)
       SELECT ?, ?, NULL, ?
       WHERE NOT EXISTS (SELECT 1 FROM people WHERE legacy_profile_id = ?)`
    );
    const insertLink = this.db.prepare(
      `INSERT INTO person_invite_contacts (person_id, email, source)
       VALUES (?, ?, 'profile')
       ON CONFLICT(person_id, email) DO NOTHING`
    );
    for (const profile of profiles) {
      const email = this._normalizeEmail(profile.email);
      if (email && isRoomContact({ email, source: "profile" })) continue;
      const name = typeof profile.display_name === "string" ? profile.display_name.trim() : "";
      if (!name) continue;
      const personId = randomUUID();
      if (insertPerson.run(personId, name, profile.id, profile.id).changes !== 1) continue;
      if (email) insertLink.run(personId, email);
    }
  }

  _upgradePeopleIdentity() {
    this._ensurePeopleSchema();
    const version = this.db.pragma("user_version", { simple: true });
    if (version >= 6 && version < 9) {
      this.db.transaction(() => {
        this._seedPeopleFromProfiles();
        this.db.pragma("user_version = 9");
      })();
    }
  }

  _voiceLedger() {
    if (!this._voiceLedgerStore) this._voiceLedgerStore = createVoiceLedgerStore(this.db);
    return this._voiceLedgerStore;
  }

  // Samples are seeded from per-note embeddings, then the match gate flips.
  // A failure leaves the version below 10 so the next launch tries again, and
  // recognition stays on legacy centroids until seeding reports done.
  _upgradeVoiceLedger() {
    const store = this._voiceLedger();
    const version = this.db.pragma("user_version", { simple: true });
    if (version >= 6 && version < 10) {
      if (version < 9) return;
      try {
        this.db.transaction(() => {
          this._seedVoiceLedger();
          store.markSeeded();
          this.db.pragma("user_version = 10");
        })();
      } catch (error) {
        debugLogger.error("Voice ledger migration failed", { error: error.message }, "database");
      }
    }
  }

  _assignLegacyPeopleOwner() {
    const accounts = this.db.prepare("SELECT account_id FROM device_accounts").pluck().all();
    const owner = legacyOwnerAccount(accounts);
    if (!owner) return;
    this.db
      .prepare(
        `UPDATE people SET account_id = ?, updated_at = CURRENT_TIMESTAMP
         WHERE account_id IS NULL AND legacy_profile_id IS NOT NULL AND deleted_at IS NULL`
      )
      .run(owner);
  }

  // speaker_profiles stay as the pre-migration record. People and invite links
  // are created for profiles that do not have them yet. Samples come from each
  // note embedding joined to its mapping, never from the profile centroid.
  _seedVoiceLedger() {
    this._seedPeopleFromProfiles();
    this._assignLegacyPeopleOwner();
    const rows = this.db
      .prepare(
        `SELECT note_speaker_embeddings.note_id AS noteId,
                note_speaker_embeddings.speaker_id AS speakerId,
                note_speaker_embeddings.embedding AS embedding,
                note_speaker_embeddings.embedding_version AS embeddingVersion,
                speaker_mappings.display_name AS displayName,
                people.id AS personId
         FROM note_speaker_embeddings
         JOIN speaker_mappings
           ON speaker_mappings.note_id = note_speaker_embeddings.note_id
          AND speaker_mappings.speaker_id = note_speaker_embeddings.speaker_id
         JOIN people
           ON people.legacy_profile_id = speaker_mappings.profile_id
          AND people.deleted_at IS NULL
         WHERE speaker_mappings.profile_id IS NOT NULL`
      )
      .all();
    const forgotten = new Set(
      this.db
        .prepare("SELECT key FROM voice_ledger_state WHERE key LIKE 'forgotten:%'")
        .all()
        .map((row) => row.key.slice("forgotten:".length))
    );
    const seedRows = rows.filter((row) => !forgotten.has(row.personId));
    const transcriptsByNoteId = {};
    for (const note of this.db
      .prepare("SELECT id, transcript FROM notes WHERE transcript IS NOT NULL")
      .all()) {
      try {
        const parsed = JSON.parse(note.transcript);
        if (Array.isArray(parsed)) transcriptsByNoteId[note.id] = parsed;
      } catch {
        // An unreadable transcript is no lock evidence, so the seed stays legacy_auto.
      }
    }
    this._voiceLedger().insertSeedSamples(
      planLegacySamples({
        rows: seedRows.map((row) => ({
          ...row,
          embedding: embeddingFromBuffer(row.embedding),
        })),
        transcriptsByNoteId,
      })
    );
  }

  voiceLedgerMatchingEnabled() {
    try {
      return this._voiceLedger().matchingEnabled();
    } catch (error) {
      debugLogger.error("Voice ledger gate unreadable", { error: error.message }, "database");
      return false;
    }
  }

  recognizeMeetingVoice(embedding, { preferredPersonIds = null, legacyMatch } = {}) {
    const ledgerEnabled = this.voiceLedgerMatchingEnabled();
    const result = recognizeVoice({
      ledgerEnabled,
      embedding,
      people: ledgerEnabled ? this._voiceLedger().matchPeople(this._visibleAccountId()) : [],
      preferredPersonIds,
      legacyMatch,
    });
    if (result.source === "ledger" && result.match?.personId) {
      const person = this.db
        .prepare("SELECT display_name, legacy_profile_id FROM people WHERE id = ?")
        .get(result.match.personId);
      result.match = {
        ...result.match,
        displayName: person?.display_name ?? null,
        profileId: person?.legacy_profile_id ?? null,
      };
    }
    return result;
  }

  recordUserVoiceLabel({ profileId, noteId, speakerId, embedding, displayName } = {}) {
    const person = this._personByLegacyProfile(profileId);
    if (!person) return { recorded: false, reason: "no_person" };
    if (isRecorderSelf({ displayName, speakerId })) return { refused: true, reason: "recorder" };
    const evidence = this.db
      .prepare(
        `SELECT id, embedding, embedding_version, source FROM voice_evidence
         WHERE note_id = ? AND cluster_id = ?`
      )
      .all(noteId, String(speakerId));
    const clusterKey = `cluster:${noteId}:${speakerId}`;
    if (evidence.length > 0) {
      return this._voiceLedger().applyUserCorrection({
        source: "user_voice",
        winnerPersonId: person.id,
        // Cluster-keyed provisional and legacy samples share this speaker and
        // are not the evidence rows. Listing the cluster key retires them.
        evidenceKeys: [...new Set([...evidence.map((row) => row.id), clusterKey])],
        additions: evidence.map((row) => ({
          evidenceKey: row.id,
          evidenceId: row.id,
          noteId,
          speakerId: String(speakerId),
          embedding: embeddingFromBuffer(row.embedding),
          embeddingVersion: row.embedding_version,
          provenance: "user_voice",
          source: row.source,
          // The caller already refused the recorder. Another mic voice is someone else.
          recorder: false,
          personId: person.id,
        })),
      });
    }
    if (!embedding) {
      return this._voiceLedger().applyUserCorrection({
        source: "user_voice",
        winnerPersonId: person.id,
        evidenceKeys: [clusterKey],
        additions: [],
      });
    }
    return this._voiceLedger().applyUserCorrection({
      source: "user_voice",
      winnerPersonId: person.id,
      additions: [
        {
          evidenceKey: clusterKey,
          noteId,
          speakerId: String(speakerId),
          embedding: embeddingFromBuffer(embedding),
          embeddingVersion: EMBEDDING_VERSION,
          provenance: "user_voice",
          personId: person.id,
        },
      ],
    });
  }

  recordProvisionalVoice({
    profileId,
    noteId,
    speakerId,
    embedding,
    provenance = "auto_invite",
  } = {}) {
    const person = this._personByLegacyProfile(profileId);
    if (!person || isRecorderSelf({ displayName: person.display_name, speakerId })) {
      return { recorded: false, reason: "recorder" };
    }
    if (!embedding) return { recorded: false, reason: "no_embedding" };
    return this._voiceLedger().recordProvisional({
      personId: person.id,
      evidenceKey: `cluster:${noteId}:${speakerId}`,
      noteId,
      speakerId: String(speakerId),
      embedding: embeddingFromBuffer(embedding),
      embeddingVersion: EMBEDDING_VERSION,
      provenance,
      source: provenance,
    });
  }

  undoVoiceCorrection(correctionId, at) {
    return this._voiceLedger().undo(correctionId, at);
  }

  forgetPerson(personId) {
    const result = this._voiceLedger().forgetPerson(personId);
    require("./sync/voicePrivacy").scrubForgottenVoice(this.db, personId);
    return result;
  }

  withdrawAutoInvite(noteId) {
    return this._voiceLedger().withdrawProvisional(noteId, "auto_invite");
  }

  openSpeakerCorrection(noteId, at = Date.now()) {
    const [latest] = this._voiceLedger().openCorrections(noteId, at);
    if (!latest) return null;
    const moves = latest.journal?.sweep?.moves || [];
    return {
      correctionId: latest.id,
      expiresAt: latest.expiresAt,
      voiceLearned:
        latest.journal?.pendingEvidence === true ? false : latest.journal?.voiceLearned === true,
      pendingEvidence: latest.journal?.pendingEvidence === true,
      offers: moves.filter((move) => move.tier === "offer"),
    };
  }

  // Transcript fields plus the mapping, profile name, and any person this
  // correction created. A newer correction on the same lines wins.
  undoSpeakerCorrection(correctionId, at = Date.now()) {
    if (this._speakerCorrectionSuperseded(correctionId, at)) {
      return { undone: false, reason: "superseded" };
    }
    const result = this._voiceLedger().undo(correctionId, at, (journal) => {
      const transcript = journal?.transcript;
      if (transcript?.noteId && Array.isArray(transcript.before)) {
        const note = this.getNote(transcript.noteId);
        if (note?.transcript) {
          let segments = [];
          try {
            segments = JSON.parse(note.transcript);
          } catch {
            segments = null;
          }
          if (Array.isArray(segments)) {
            const byId = new Map(transcript.before.map((row) => [row.id, row]));
            const next = segments.map((segment) => {
              const snap = byId.get(segment.id);
              if (!snap) return segment;
              const restored = { ...segment };
              for (const field of SPEAKER_FIELDS) {
                if (Object.prototype.hasOwnProperty.call(snap, field))
                  restored[field] = snap[field];
                else delete restored[field];
              }
              return restored;
            });
            const saved = this.updateNote(transcript.noteId, { transcript: JSON.stringify(next) });
            if (!saved?.success)
              throw new Error(saved?.error || "Could not restore the transcript");
          }
        }
      }
      this._restoreSpeakerCorrectionIdentity(journal);
    });
    if (!result?.undone) return result;
    const noteId = result.journal?.transcript?.noteId;
    const note = noteId != null ? this.getNote(noteId) : null;
    let segments = [];
    try {
      segments = note?.transcript ? JSON.parse(note.transcript) : [];
    } catch {
      segments = [];
    }
    return { ...result, note, segments };
  }

  _speakerCorrectionSuperseded(correctionId, at) {
    const row = this.db
      .prepare("SELECT created_at, journal FROM voice_sample_corrections WHERE id = ?")
      .get(correctionId);
    if (!row) return false;
    let journal = {};
    try {
      journal = JSON.parse(row.journal);
    } catch {
      return false;
    }
    const noteId = journal?.transcript?.noteId;
    const ids = new Set((journal?.transcript?.before || []).map((line) => line.id).filter(Boolean));
    if (noteId == null || ids.size === 0) return false;
    const newer = this.db
      .prepare(
        `SELECT journal FROM voice_sample_corrections
         WHERE id != ? AND undone_at IS NULL AND created_at > ? AND expires_at > ?`
      )
      .all(correctionId, row.created_at, at);
    for (const other of newer) {
      let otherJournal = {};
      try {
        otherJournal = JSON.parse(other.journal);
      } catch {
        continue;
      }
      if (otherJournal?.transcript?.noteId !== noteId) continue;
      if ((otherJournal.transcript.before || []).some((line) => ids.has(line.id))) return true;
    }
    return false;
  }

  _restoreSpeakerCorrectionIdentity(journal) {
    const identity = journal?.identity;
    if (!identity) return;
    const noteId = journal?.transcript?.noteId;
    if (identity.createdPersonId) {
      this.db
        .prepare(
          `UPDATE people SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND deleted_at IS NULL`
        )
        .run(identity.createdPersonId);
    }
    const before = identity.profileBefore;
    if (before?.id != null) {
      this.db
        .prepare(
          `UPDATE speaker_profiles SET display_name = ?, email = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
        )
        .run(before.display_name, before.email ?? null, before.id);
      if (before.personId && before.personName) {
        this.db
          .prepare(
            `UPDATE people SET display_name = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND deleted_at IS NULL`
          )
          .run(before.personName, before.personId);
      }
    }
    if (identity.speakerId && noteId != null) {
      if (identity.mappingBefore) {
        this.setSpeakerMapping(
          noteId,
          identity.speakerId,
          identity.mappingBefore.profileId ?? null,
          identity.mappingBefore.displayName
        );
      } else {
        this.removeSpeakerMapping(noteId, identity.speakerId);
      }
    }
  }

  // Names the profile the mapping already points at. The cluster centroid is
  // not written into the legacy embedding: that would train on the whole
  // cluster and skip the coherent core.
  _renameSpeakerProfile(profileId, displayName, email) {
    const existing = this._findSpeakerProfile(profileId);
    if (!existing || typeof displayName !== "string" || !displayName.trim()) return null;
    const person = this._personByLegacyProfile(existing.id);
    const before = {
      id: existing.id,
      display_name: existing.display_name,
      email: existing.email,
      personId: person?.id || null,
      personName: person?.display_name || null,
    };
    const normalizedEmail =
      email == null || email === "" ? existing.email : this._normalizeEmail(email);
    this.db
      .prepare(
        `UPDATE speaker_profiles SET display_name = ?, email = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
      )
      .run(displayName, normalizedEmail ?? null, existing.id);
    const updated = this._findSpeakerProfile(existing.id);
    this._syncPersonForProfile(updated, normalizedEmail, "manual");
    return { profile: updated, before };
  }

  _evidenceForCorrection(noteId) {
    return this.listVoiceEvidence(noteId).map((row) => ({
      id: row.id,
      noteId: row.note_id,
      clusterId: row.cluster_id,
      startMs: row.start_ms,
      endMs: row.end_ms,
      embedding: embeddingFromBuffer(row.embedding),
      embeddingVersion: row.embedding_version,
      source: row.source,
      anchorMs: row.anchor_ms,
    }));
  }

  _segmentsForCorrection(segments, evidence) {
    const anchor = (evidence || []).find((row) => row.anchorMs != null)?.anchorMs ?? null;
    const shifted = (segments || []).map((segment) => {
      let startMs = segment.timestamp;
      let endMs = segment.endTimestamp;
      if (anchor != null && typeof startMs === "number" && startMs > 1e11) {
        startMs -= anchor;
        if (typeof segment.endTimestamp === "number") endMs = segment.endTimestamp - anchor;
      }
      return { ...segment, startMs, endMs };
    });
    return deriveSegmentBounds(shifted, evidence);
  }

  applySpeakerCorrection({
    noteId,
    intent = "rename",
    speakerId = null,
    segmentIds = null,
    displayName = null,
    email = null,
    profileId = null,
    personId = null,
    live = false,
    now = Date.now(),
    correctionId = null,
  } = {}) {
    const note = this.getNote(noteId);
    if (!note) return { success: false, error: "Note not found" };
    let stored = [];
    try {
      stored = note.transcript ? JSON.parse(note.transcript) : [];
    } catch {
      stored = [];
    }
    if (!Array.isArray(stored)) stored = [];
    const evidence = this._evidenceForCorrection(noteId);
    const segments = this._segmentsForCorrection(stored, evidence);

    const clusterEmbeddings = {};
    for (const row of this.getNoteSpeakerEmbeddings(noteId) || []) {
      clusterEmbeddings[row.speaker_id] = embeddingFromBuffer(row.embedding);
    }

    let outcome;
    try {
      outcome = this.db.transaction(() => {
        let person = null;
        if (personId) {
          person = this.db
            .prepare("SELECT * FROM people WHERE id = ? AND deleted_at IS NULL")
            .get(personId);
        }
        if (!person && profileId != null) person = this._personByLegacyProfile(profileId);
        const mapping = speakerId
          ? (this.getSpeakerMappings(noteId) || []).find((row) => row.speaker_id === speakerId)
          : null;
        const loser = mapping?.profile_id ? this._personByLegacyProfile(mapping.profile_id) : null;
        // A typed name or an invite pick sends no profile id. The mapping's
        // profile is whoever auto-match already chose, so renaming it would
        // rewrite that person in every note. Only an explicit id renames.
        const explicitProfileId = profileId != null && profileId !== "";
        let resolvedProfileId = explicitProfileId ? profileId : null;
        let profileBefore = null;
        let createdPersonId = null;
        let createdByProfile = false;
        const renaming = intent !== "reassign" && Boolean(speakerId) && Boolean(displayName);
        const personBeforeRename = person?.id || null;
        if (renaming && explicitProfileId) {
          const renamed = this._renameSpeakerProfile(profileId, displayName, email);
          if (renamed?.profile) {
            resolvedProfileId = renamed.profile.id;
            profileBefore = renamed.before;
            // The caller's person stays the winner. Adopting the profile's
            // person would make a third party's samples look retired instead
            // of refusing the correction.
            if (!person) {
              person = this._personByLegacyProfile(resolvedProfileId);
              if (person && person.id !== personBeforeRename) createdByProfile = true;
            }
          }
        } else if (!person && displayName && !explicitProfileId) {
          const target = this._resolveSpeakerTargetByName(displayName, email);
          if (target?.person) {
            person = target.person;
            if (target.profile) resolvedProfileId = target.profile.id;
          }
        }
        if (!person && displayName) {
          person = this.createPerson({
            displayName,
            email,
            source: "manual",
          });
          createdPersonId = person?.id || null;
        } else if (createdByProfile && person?.id) {
          createdPersonId = person.id;
        }
        const plan = planSpeakerCorrection({
          segments,
          evidence,
          intent,
          speakerId,
          segmentIds,
          personId: person?.id || null,
          displayName,
          loserPersonId: loser?.id && loser.id !== person?.id ? loser.id : null,
          noteId,
          clusterEmbeddings,
        });
        const nextSegments = plan.segments.map(({ startMs, endMs, ...segment }) => segment);
        const sweep =
          plan.scope === "lines"
            ? planCorrectionSweep({
                lines: plan.sweepLines,
                correctedEmbedding: plan.correctedEmbedding,
              })
            : { moves: [], writesLedger: false };
        const id = correctionId || randomUUID();
        const identity = {};
        if (renaming) {
          identity.speakerId = speakerId;
          identity.mappingBefore = mapping
            ? {
                profileId: mapping.profile_id ?? null,
                displayName: mapping.display_name ?? null,
              }
            : null;
        }
        if (profileBefore) identity.profileBefore = profileBefore;
        if (createdPersonId) identity.createdPersonId = createdPersonId;
        const journal = {
          transcript: { noteId, before: plan.transcriptBefore },
          sweep: { moves: sweep.moves },
          pendingEvidence: live === true && Boolean(plan.ledger),
          voiceLearned: plan.voiceLearned === true && live !== true,
          request:
            live === true
              ? {
                  intent,
                  speakerId,
                  segmentIds,
                  personId: person?.id || null,
                  displayName,
                  email,
                  profileId: resolvedProfileId,
                  loserPersonId: loser?.id || null,
                  noteId,
                }
              : undefined,
          displayName,
          ...(Object.keys(identity).length > 0 ? { identity } : {}),
        };
        const saved = this.updateNote(noteId, { transcript: JSON.stringify(nextSegments) });
        if (!saved?.success) throw new Error(saved?.error || "Could not save the transcript");
        if (renaming) {
          this.setSpeakerMapping(noteId, speakerId, resolvedProfileId, displayName);
        }
        if (plan.ledger && live !== true) {
          const ledger = this._voiceLedger().applyUserCorrection({
            ...plan.ledger,
            correctionId: id,
            now,
            journal,
          });
          if (ledger.refused) {
            const error = new Error(ledger.reason || "refused");
            error.refusal = ledger;
            throw error;
          }
          if (!ledger.recorded) {
            this._voiceLedger().saveJournal({
              correctionId: id,
              winnerPersonId: person?.id || null,
              createdAt: now,
              journal,
            });
          }
        } else {
          this._voiceLedger().saveJournal({
            correctionId: id,
            winnerPersonId: person?.id || null,
            createdAt: now,
            journal,
          });
        }
        return {
          id,
          plan,
          sweep,
          person,
          resolvedProfileId,
          savedNote: saved.note,
          nextSegments,
        };
      })();
    } catch (error) {
      return {
        success: false,
        error: error.refusal?.reason || error.message || "refused",
      };
    }
    const { id, plan, sweep, person, resolvedProfileId, savedNote, nextSegments } = outcome;

    const offers = (sweep.moves || []).filter((move) => move.tier !== "auto");
    const autos = (sweep.moves || []).filter((move) => move.tier === "auto");
    if (autos.length > 0) {
      this.applySpeakerSweep({
        noteId,
        correctionId: id,
        segmentIds: autos.map((move) => move.segmentId),
        now,
      });
    }
    const fresh = this.getNote(noteId);
    let freshSegments = nextSegments;
    try {
      freshSegments = fresh?.transcript ? JSON.parse(fresh.transcript) : nextSegments;
    } catch {
      freshSegments = nextSegments;
    }
    return {
      success: true,
      correctionId: id,
      voiceLearned: plan.voiceLearned === true && live !== true,
      pendingEvidence: live === true && Boolean(plan.ledger),
      lockKind: plan.lockKind,
      scope: plan.scope,
      personId: person?.id || null,
      profileId: resolvedProfileId,
      offers,
      writesLedger: sweep.writesLedger === true,
      segments: freshSegments,
      note: fresh || savedNote,
    };
  }

  // Accepted offers and measured auto-moves change labels only. The sweep
  // planner never receives the ledger, and this path does not write samples.
  applySpeakerSweep({ noteId, correctionId, segmentIds, now = Date.now() } = {}) {
    const open = this._voiceLedger().openCorrections(noteId, now);
    const source = open.find((row) => row.id === correctionId);
    if (!source) return { success: false, error: "no_correction" };
    const allowed = new Map(
      (source.journal?.sweep?.moves || []).map((move) => [move.segmentId, move])
    );
    const ids = (segmentIds || []).filter((segmentId) => allowed.has(segmentId));
    if (ids.length === 0) return { success: false, error: "no_moves" };
    const note = this.getNote(noteId);
    if (!note?.transcript) return { success: false, error: "Note not found" };
    const segments = JSON.parse(note.transcript);
    const idSet = new Set(ids);
    const before = [];
    const displayName = source.journal?.displayName || source.journal?.request?.displayName || null;
    const personId = source.winnerPersonId || source.journal?.request?.personId || null;
    const next = segments.map((segment) => {
      if (!idSet.has(segment.id) || segment.speakerLockKind === "user-line") return segment;
      const snap = {};
      snap.id = segment.id;
      for (const field of SPEAKER_FIELDS) {
        if (segment[field] !== undefined) snap[field] = segment[field];
      }
      before.push(snap);
      return {
        ...segment,
        speakerName: displayName || segment.speakerName,
        ...(personId ? { personId } : {}),
        speakerLocked: true,
        speakerLockSource: "user",
        speakerLockKind: "user-label",
        speakerStatus: "locked",
        speakerIsPlaceholder: false,
        speakerNameFromUser: true,
      };
    });
    if (before.length === 0) return { success: false, error: "no_moves" };
    const samplesBefore = this.db.prepare("SELECT COUNT(*) AS n FROM voice_samples").get().n;
    const sweepId = randomUUID();
    this.db.transaction(() => {
      const saved = this.updateNote(noteId, { transcript: JSON.stringify(next) });
      if (!saved?.success) throw new Error(saved?.error || "Could not save the sweep");
      this._voiceLedger().saveJournal({
        correctionId: sweepId,
        winnerPersonId: personId,
        createdAt: now,
        journal: {
          transcript: { noteId, before },
          sweep: { applied: ids },
          displayName,
          writesLedger: false,
        },
      });
    })();
    const samplesAfter = this.db.prepare("SELECT COUNT(*) AS n FROM voice_samples").get().n;
    return {
      success: true,
      correctionId: sweepId,
      moved: before.length,
      ledgerWrites: samplesAfter - samplesBefore,
    };
  }

  settlePendingSpeakerCorrections(noteId) {
    const pending = this._voiceLedger()
      .openCorrections(noteId)
      .filter((row) => row.journal?.pendingEvidence && row.journal?.request);
    const settled = [];
    for (const row of pending) {
      const request = row.journal.request;
      const note = this.getNote(noteId);
      if (!note) continue;
      let stored = [];
      try {
        stored = note.transcript ? JSON.parse(note.transcript) : [];
      } catch {
        stored = [];
      }
      const evidence = this._evidenceForCorrection(noteId);
      if (evidence.length === 0) continue;
      const clusterEmbeddings = {};
      for (const embeddingRow of this.getNoteSpeakerEmbeddings(noteId) || []) {
        clusterEmbeddings[embeddingRow.speaker_id] = embeddingFromBuffer(embeddingRow.embedding);
      }
      const plan = planSpeakerCorrection({
        segments: this._segmentsForCorrection(stored, evidence),
        evidence,
        intent: request.intent,
        speakerId: request.speakerId,
        segmentIds: request.segmentIds,
        personId: request.personId,
        displayName: request.displayName,
        loserPersonId: request.loserPersonId,
        noteId,
        clusterEmbeddings,
      });
      if (!plan.ledger) {
        this._voiceLedger().saveJournal({
          correctionId: row.id,
          journal: { pendingEvidence: false, voiceLearned: false },
        });
        settled.push({ correctionId: row.id, voiceLearned: false });
        continue;
      }
      const ledger = this._voiceLedger().applyUserCorrection({
        ...plan.ledger,
        correctionId: row.id,
        journal: {
          transcript: row.journal.transcript,
          sweep:
            plan.scope === "lines"
              ? planCorrectionSweep({
                  lines: plan.sweepLines,
                  correctedEmbedding: plan.correctedEmbedding,
                })
              : row.journal.sweep,
          displayName: request.displayName,
          request,
          pendingEvidence: false,
          voiceLearned: plan.voiceLearned === true,
        },
      });
      settled.push({ correctionId: row.id, voiceLearned: plan.voiceLearned, ledger });
    }
    return settled;
  }

  _orderedMessages(id, columns = "*") {
    return orderedMessages(
      this.db
        .prepare(
          `SELECT ${this.hasMessageIds ? columns : "*"} FROM agent_messages WHERE conversation_id = ? ORDER BY id`
        )
        .all(id)
    );
  }

  _insertAgentMessage(conversationId, { role, content, metadata, created_at }, previous) {
    // Keep chats usable while a failed Private split waits for the next launch.
    const ids = this.hasMessageIds ? nextMessage(role, previous) : null;
    const result = this.db
      .prepare(
        `INSERT INTO agent_messages (conversation_id,role,content,metadata,created_at
        ${ids ? ",client_message_id,turn_client_id,predecessor_client_id" : ""})
       VALUES (?,?,?,?,coalesce(?,CURRENT_TIMESTAMP)${ids ? ",?,?,?" : ""})`
      )
      .run(
        conversationId,
        role,
        content,
        metadata,
        created_at ?? null,
        ...Object.values(ids || {})
      );
    return { ...ids, id: result.lastInsertRowid };
  }

  _getOwnedConversation(id) {
    const scope = this._ownedRowScope("agent_conversations");
    return (
      this.db
        .prepare(
          `SELECT * FROM agent_conversations WHERE id = ? AND deleted_at IS NULL AND ${scope.sql}`
        )
        .get(id, ...scope.params) || null
    );
  }

  createAgentConversation(title = "Untitled", noteId = null, spaceId = null, folderId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.transaction(() => {
        let note = null;
        let space = null;
        let folder = null;

        if (noteId != null) {
          note = this.getNote(noteId);
          if (!note || note.deleted_at) return null;
          if (note.folder_id != null) {
            const noteFolder = this._getFolderInAccountScope(note.folder_id);
            if (!noteFolder || noteFolder.deleted_at || noteFolder.space_id !== note.space_id) {
              return null;
            }
          }
        }
        if (spaceId != null) {
          space = this.getSpace(spaceId);
          if (!space) return null;
        }
        if (folderId != null) {
          folder = this._getFolderInAccountScope(folderId);
          if (!folder || folder.deleted_at || !this.getSpace(folder.space_id)) return null;
        }
        if (folder && spaceId != null && folder.space_id !== spaceId) return null;
        if (note && spaceId != null && note.space_id !== spaceId) return null;
        if (note && folderId != null && note.folder_id !== folderId) return null;

        const clientConversationId = randomUUID();
        const result = this.db
          .prepare(
            "INSERT INTO agent_conversations (title, note_id, space_id, folder_id, client_conversation_id, account_id) VALUES (?, ?, ?, ?, ?, ?)"
          )
          .run(title, noteId, spaceId, folderId, clientConversationId, this.activeAccountId);
        return this.db
          .prepare("SELECT * FROM agent_conversations WHERE id = ?")
          .get(result.lastInsertRowid);
      })();
    } catch (error) {
      debugLogger.error("Error creating agent conversation", { error: error.message }, "database");
      throw error;
    }
  }

  getConversationsForNote(noteId, limit = 20) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return [];
      // A team note is shared, but each member sees only their own chats about
      // it. Its delete retires all of them, as it does arriving by pull on each
      // member's own device, and each tombstone waits for its owner's token.
      const scope = this._ownedRowScope("agent_conversations", "c");
      return this.db
        .prepare(
          `SELECT c.id, c.title, c.created_at, c.updated_at,
            COUNT(m.id) AS message_count
          FROM agent_conversations c
          LEFT JOIN agent_messages m ON m.conversation_id = c.id
          WHERE c.note_id = ? AND c.deleted_at IS NULL AND ${scope.sql}
          GROUP BY c.id
          ORDER BY datetime(c.updated_at) DESC
          LIMIT ?`
        )
        .all(noteId, ...scope.params, limit);
    } catch (error) {
      debugLogger.error(
        "Error getting conversations for note",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  // Space-root scope (folderId null) intentionally excludes folder-scoped
  // conversations — each container surfaces only its own chats.
  getConversationsForContainer(spaceId, folderId = null, limit = 20) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (folderId != null) {
        const folder = this._getFolderInAccountScope(folderId);
        if (!folder || folder.deleted_at) return [];
      } else if (!this.getSpace(spaceId)) {
        return [];
      }
      // A chat with no owner is device-owned (a guest's, or one from before
      // chats carried an account) and stays visible to everyone.
      const scopeFilter =
        folderId != null ? "c.folder_id = ?" : "c.space_id = ? AND c.folder_id IS NULL";
      const accountScope = this._ownedRowScope("agent_conversations", "c");
      const params = [folderId != null ? folderId : spaceId, ...accountScope.params, limit];
      return this.db
        .prepare(
          `SELECT c.id, c.title, c.created_at, c.updated_at,
            COUNT(m.id) AS message_count
          FROM agent_conversations c
          LEFT JOIN agent_messages m ON m.conversation_id = c.id
          WHERE ${scopeFilter} AND c.deleted_at IS NULL AND ${accountScope.sql}
          GROUP BY c.id
          ORDER BY datetime(c.updated_at) DESC
          LIMIT ?`
        )
        .all(...params);
    } catch (error) {
      debugLogger.error(
        "Error getting conversations for container",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  getAgentConversations(limit = 50) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._ownedRowScope("agent_conversations");
      return this.db
        .prepare(
          `SELECT * FROM agent_conversations WHERE deleted_at IS NULL AND space_id IS NULL AND folder_id IS NULL AND ${scope.sql} ORDER BY datetime(updated_at) DESC LIMIT ?`
        )
        .all(...scope.params, limit);
    } catch (error) {
      debugLogger.error("Error getting agent conversations", { error: error.message }, "database");
      throw error;
    }
  }

  getAgentConversation(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // A fork names its parent only to an account that can open the parent.
      const scope = this._ownedRowScope("agent_conversations", "c");
      const parentScope = this._ownedRowScope("agent_conversations", "p");
      const noteScope = this._accountScopeCondition("n");
      const conversation = this.db
        .prepare(
          `SELECT c.*, p.title AS parent_title, n.space_id AS note_space_id, n.deleted_at AS note_deleted_at
           FROM agent_conversations c
           LEFT JOIN agent_conversations p
             ON p.id = c.parent_conversation_id AND p.deleted_at IS NULL AND ${parentScope.sql}
           LEFT JOIN notes n ON n.id = c.note_id AND ${noteScope.sql}
           WHERE c.id = ? AND c.deleted_at IS NULL AND ${scope.sql}`
        )
        .get(...parentScope.params, ...noteScope.params, id, ...scope.params);
      if (!conversation) return null;
      const messages = this._orderedMessages(id);
      return { ...conversation, messages };
    } catch (error) {
      debugLogger.error("Error getting agent conversation", { error: error.message }, "database");
      throw error;
    }
  }

  deleteAgentConversation(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._ownedRowScope("agent_conversations");
      // No create request has carried this chat, so it leaves the device now
      // with its messages. A chat held by a pending folder delete is already a
      // tombstone and stays one, so a denied folder delete can still restore it.
      const neverSent = this.db
        .prepare(
          `SELECT 1 FROM agent_conversations WHERE id = ? AND deleted_at IS NULL AND cloud_id IS NULL AND cloud_create_attempted = 0 AND ${scope.sql}`
        )
        .get(id, ...scope.params);
      if (neverSent) return this.hardDeleteConversation(id);
      // As with Clear history, the tombstone is the deleter's to push.
      const result = this.db
        .prepare(
          `UPDATE agent_conversations SET deleted_at = datetime('now'), sync_status = 'pending', updated_at = datetime('now'), account_id = COALESCE(account_id, ?) WHERE id = ? AND ${scope.sql}`
        )
        .run(this.activeAccountId, id, ...scope.params);
      return { success: result.changes > 0 };
    } catch (error) {
      debugLogger.error("Error deleting agent conversation", { error: error.message }, "database");
      throw error;
    }
  }

  updateAgentConversationTitle(id, title) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._ownedRowScope("agent_conversations");
      const result = this.db
        .prepare(
          `UPDATE agent_conversations SET title = ?, updated_at = CURRENT_TIMESTAMP, sync_status = 'pending' WHERE id = ? AND deleted_at IS NULL AND ${scope.sql}`
        )
        .run(title, id, ...scope.params);
      return { success: result.changes > 0 };
    } catch (error) {
      debugLogger.error(
        "Error updating agent conversation title",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  saveGoogleTokens(tokens) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        `INSERT INTO google_calendar_tokens (google_email, access_token, refresh_token, expires_at, scope)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(google_email) DO UPDATE SET
           access_token = excluded.access_token,
           refresh_token = excluded.refresh_token,
           expires_at = excluded.expires_at,
           scope = excluded.scope,
           updated_at = CURRENT_TIMESTAMP`
      );
      stmt.run(
        tokens.google_email,
        tokens.access_token,
        tokens.refresh_token,
        tokens.expires_at,
        tokens.scope
      );
      return { success: true };
    } catch (error) {
      debugLogger.error("Error saving Google tokens", { error: error.message }, "gcal");
      throw error;
    }
  }

  getGoogleTokens() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.prepare("SELECT * FROM google_calendar_tokens LIMIT 1").get() || null;
    } catch (error) {
      debugLogger.error("Error getting Google tokens", { error: error.message }, "gcal");
      throw error;
    }
  }

  getGoogleTokensByEmail(email) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return (
        this.db.prepare("SELECT * FROM google_calendar_tokens WHERE google_email = ?").get(email) ||
        null
      );
    } catch (error) {
      debugLogger.error("Error getting Google tokens by email", { error: error.message }, "gcal");
      throw error;
    }
  }

  addAgentMessage(conversationId, role, content, metadata) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.transaction(() => {
        const conversation = this._getOwnedConversation(conversationId);
        if (!conversation) return null;

        const previous = this._orderedMessages(
          conversationId,
          "client_message_id,turn_client_id,predecessor_client_id,created_at"
        ).at(-1);
        const result = this._insertAgentMessage(
          conversationId,
          {
            role,
            content,
            metadata: metadata ? JSON.stringify(metadata) : null,
          },
          previous
        );
        // A local message marks the conversation pending.
        this.db
          .prepare(
            "UPDATE agent_conversations SET updated_at = CURRENT_TIMESTAMP, sync_status = 'pending' WHERE id = ? AND deleted_at IS NULL"
          )
          .run(conversationId);
        return this.db.prepare("SELECT * FROM agent_messages WHERE id = ?").get(result.id);
      })();
    } catch (error) {
      debugLogger.error("Error adding agent message", { error: error.message }, "database");
      throw error;
    }
  }

  // A reply saved while it waited on the user is completed in place.
  updateAgentMessage(id, content, metadata) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._ownedRowScope("agent_conversations", "c");
      return this.db.transaction(() => {
        const message = this.db
          .prepare(
            `SELECT m.conversation_id FROM agent_messages m
             JOIN agent_conversations c ON c.id = m.conversation_id
             WHERE m.id = ? AND c.deleted_at IS NULL AND ${scope.sql}`
          )
          .get(id, ...scope.params);
        if (!message) return null;

        this.db
          .prepare("UPDATE agent_messages SET content = ?, metadata = ? WHERE id = ?")
          .run(content, metadata ? JSON.stringify(metadata) : null, id);
        // A reply the push skipped while it had no text goes up once it has some.
        this.db
          .prepare(
            "UPDATE agent_conversations SET updated_at = CURRENT_TIMESTAMP, sync_status = 'pending' WHERE id = ?"
          )
          .run(message.conversation_id);
        return this.db.prepare("SELECT * FROM agent_messages WHERE id = ?").get(id);
      })();
    } catch (error) {
      debugLogger.error("Error updating agent message", { error: error.message }, "database");
      throw error;
    }
  }

  // A new chat with the history up to and including one message, in order and
  // with its metadata. The original is never modified. The fork is the forking
  // account's, like any chat it creates.
  forkAgentConversation(conversationId, throughMessageId, forkContext = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const forkId = this.db.transaction(() => {
        const source = this._getOwnedConversation(conversationId);
        if (!source) return null;
        const messages = this._orderedMessages(conversationId);
        const count = messages.findIndex((row) => row.id === throughMessageId) + 1;
        if (!count) return null;

        const result = this.db
          .prepare(
            `INSERT INTO agent_conversations
               (title, note_id, space_id, folder_id, client_conversation_id,
                parent_conversation_id, parent_client_conversation_id,
                fork_message_count, fork_context, account_id, device_only)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            source.title,
            source.note_id,
            source.space_id,
            source.folder_id,
            randomUUID(),
            conversationId,
            source.client_conversation_id,
            count,
            forkContext || null,
            // A fork copies its source's messages, so it stays with the source's
            // account: signed out, an unattributed copy would show them to the
            // next account to sign in.
            source.account_id ?? this.activeAccountId,
            source.device_only
          );
        let previous;
        for (const row of messages.slice(0, count))
          previous = this._insertAgentMessage(result.lastInsertRowid, row, previous);
        return result.lastInsertRowid;
      })();
      return forkId == null ? null : this.getAgentConversation(forkId);
    } catch (error) {
      debugLogger.error("Error forking agent conversation", { error: error.message }, "database");
      throw error;
    }
  }

  getAllGoogleTokens() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.prepare("SELECT * FROM google_calendar_tokens").all();
    } catch (error) {
      debugLogger.error("Error getting all Google tokens", { error: error.message }, "gcal");
      throw error;
    }
  }

  getGoogleAccounts() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db
        .prepare("SELECT google_email AS email FROM google_calendar_tokens ORDER BY created_at ASC")
        .all();
    } catch (error) {
      debugLogger.error("Error getting Google accounts", { error: error.message }, "gcal");
      throw error;
    }
  }

  removeGoogleAccount(email) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction(() => {
        const calendarIds = this.db
          .prepare("SELECT id FROM google_calendars WHERE account_email = ?")
          .all(email)
          .map((c) => c.id);
        if (calendarIds.length > 0) {
          const placeholders = calendarIds.map(() => "?").join(", ");
          this.db
            .prepare(
              `DELETE FROM calendar_events WHERE provider = 'google' AND calendar_id IN (${placeholders})`
            )
            .run(...calendarIds);
        }
        this.db.prepare("DELETE FROM google_calendars WHERE account_email = ?").run(email);
        this.db.prepare("DELETE FROM google_calendar_tokens WHERE google_email = ?").run(email);
        this._removeContactSources("source = ?", contactSource("google", email));
      });
      transaction();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error removing Google account", { error: error.message }, "gcal");
      throw error;
    }
  }

  deleteGoogleTokens() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db.prepare("DELETE FROM google_calendar_tokens").run();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error deleting Google tokens", { error: error.message }, "gcal");
      throw error;
    }
  }

  saveGoogleCalendars(calendars, accountEmail = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        `INSERT INTO google_calendars (id, summary, description, background_color, account_email, is_primary)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           summary = excluded.summary,
           description = excluded.description,
           background_color = excluded.background_color,
           account_email = excluded.account_email,
           is_primary = excluded.is_primary`
      );
      for (const cal of calendars) {
        stmt.run(
          cal.id,
          cal.summary,
          cal.description || null,
          cal.background_color || null,
          accountEmail,
          cal.is_primary ? 1 : 0
        );
      }
      return { success: true };
    } catch (error) {
      debugLogger.error("Error saving Google calendars", { error: error.message }, "gcal");
      throw error;
    }
  }

  applyPrimaryOnlyToSelection(primaryOnly) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare(
          "UPDATE google_calendars SET is_selected = CASE WHEN ? = 1 THEN is_primary ELSE 1 END"
        )
        .run(primaryOnly ? 1 : 0);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error applying primary-only selection", { error: error.message }, "gcal");
      throw error;
    }
  }

  getGoogleCalendars(accountEmail = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (accountEmail) {
        return this.db
          .prepare("SELECT * FROM google_calendars WHERE account_email = ?")
          .all(accountEmail);
      }
      return this.db.prepare("SELECT * FROM google_calendars").all();
    } catch (error) {
      debugLogger.error("Error getting Google calendars", { error: error.message }, "gcal");
      throw error;
    }
  }

  updateCalendarSelection(calendarId, isSelected) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare("UPDATE google_calendars SET is_selected = ? WHERE id = ?")
        .run(isSelected ? 1 : 0, calendarId);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error updating calendar selection", { error: error.message }, "gcal");
      throw error;
    }
  }

  getAgentMessages(conversationId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // Tombstoned chats keep their messages until the delete is final, so
      // only ownership is checked here, not liveness.
      const scope = this._ownedRowScope("agent_conversations");
      const owned = this.db
        .prepare(`SELECT 1 FROM agent_conversations WHERE id = ? AND ${scope.sql}`)
        .get(conversationId, ...scope.params);
      if (!owned) return [];
      return this._orderedMessages(conversationId);
    } catch (error) {
      debugLogger.error("Error getting agent messages", { error: error.message }, "database");
      throw error;
    }
  }

  getSelectedCalendars(accountEmail = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (accountEmail) {
        return this.db
          .prepare("SELECT * FROM google_calendars WHERE is_selected = 1 AND account_email = ?")
          .all(accountEmail);
      }
      return this.db.prepare("SELECT * FROM google_calendars WHERE is_selected = 1").all();
    } catch (error) {
      debugLogger.error("Error getting selected calendars", { error: error.message }, "gcal");
      throw error;
    }
  }

  upsertCalendarEvents(events) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction((eventList) => {
        const stmt = this.db.prepare(
          "INSERT OR REPLACE INTO calendar_events (id, calendar_id, provider, summary, start_time, end_time, is_all_day, status, availability_status, self_response_status, hangout_link, conference_data, organizer_email, attendees_count, attendees, web_link, attendees_omitted, organizer_self, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)"
        );
        for (const e of eventList) {
          stmt.run(
            e.id,
            e.calendar_id,
            e.provider || "google",
            e.summary || null,
            e.start_time,
            e.end_time,
            e.is_all_day ? 1 : 0,
            e.status || "confirmed",
            e.availability_status || "unknown",
            e.self_response_status || "unknown",
            e.hangout_link || null,
            e.conference_data || null,
            e.organizer_email || null,
            e.attendees_count || 0,
            e.attendees || null,
            e.web_link || null,
            e.attendees_omitted ? 1 : 0,
            e.organizer_self ? 1 : 0
          );
        }
      });
      transaction(events);
      // Apple replaces its snapshot in an outer transaction and notifies on commit.
      if (!this.db.inTransaction) this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error upserting calendar events", { error: error.message }, "gcal");
      throw error;
    }
  }

  getActiveEvents() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db
        .prepare(
          dedupedEventsQuery(
            "datetime(start_time) <= datetime('now') AND datetime(end_time) > datetime('now') AND is_all_day = 0 AND status IN ('confirmed', 'tentative')"
          )
        )
        .all()
        .filter((event) => event.self_response_status !== "declined")
        .map(stripDedupeColumn);
    } catch (error) {
      debugLogger.error("Error getting active events", { error: error.message }, "gcal");
      throw error;
    }
  }

  searchNotes(query, limit = 50, spaceId = null, folderId = null, spaceIds = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const ftsQuery = buildNoteSearchQuery(query);
      if (!ftsQuery) return [];
      const accountScope = this._accountScopeCondition("n");
      const params = [ftsQuery, ...accountScope.params];
      let scopeFilter = "";
      if (spaceId != null) {
        scopeFilter += " AND n.space_id = ?";
        params.push(spaceId);
      }
      if (folderId != null) {
        scopeFilter += ` AND ${FOLDER_SUBTREE_NOTE_FILTER}`;
        params.push(folderId, folderId);
      }
      const spaceList = noteSpaceListCondition("n.space_id", spaceIds);
      if (spaceList) {
        scopeFilter += ` AND ${spaceList.sql}`;
        params.push(spaceList.param);
      }
      params.push(limit);
      return this.db
        .prepare(
          `
        SELECT n.*
        FROM notes n
        JOIN notes_fts ON notes_fts.rowid = n.id
        WHERE notes_fts MATCH ? AND n.deleted_at IS NULL AND ${accountScope.sql}${scopeFilter}
        ORDER BY notes_fts.rank
        LIMIT ?
      `
        )
        .all(...params);
    } catch (error) {
      debugLogger.error("Error searching notes", { error: error.message }, "database");
      throw error;
    }
  }

  // includeAllDay adds all-day events from today up to the day the window
  // ends in, not that day itself: the assistant's calendar tool ends each
  // window at a local midnight, rounded up to whole minutes (reminders and the
  // meeting list skip all-day events).
  getUpcomingEvents(windowMinutes = 1440, { includeAllDay = false } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const timed =
        "((datetime(start_time) > datetime('now') AND datetime(start_time) <= datetime('now', '+' || ? || ' minutes')) OR (datetime(start_time) <= datetime('now') AND datetime(end_time) > datetime('now'))) AND is_all_day = 0";
      const allDay = `is_all_day = 1 AND ${ALL_DAY_FIRST_DAY} < date('now', '+' || ? || ' minutes', 'localtime') AND ${ALL_DAY_END_DAY} > date('now', 'localtime')`;
      return this.db
        .prepare(
          dedupedEventsQuery(
            `(${includeAllDay ? `(${timed}) OR (${allDay})` : timed}) AND status IN ('confirmed', 'tentative')`
          )
        )
        .all(...(includeAllDay ? [windowMinutes, windowMinutes] : [windowMinutes]))
        .filter((event) => event.self_response_status !== "declined")
        .map(stripDedupeColumn);
    } catch (error) {
      debugLogger.error("Error getting upcoming events", { error: error.message }, "gcal");
      throw error;
    }
  }

  getCalendarEventsInRange(start, end, providers) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const rangeStart = Date.parse(start);
      const rangeEnd = Date.parse(end);
      if (!Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd <= rangeStart) {
        throw new RangeError("Invalid calendar event range");
      }

      const selectedProviders = [...new Set(providers)].filter((provider) =>
        AVAILABILITY_PROVIDERS.has(provider)
      );
      if (selectedProviders.length === 0) return [];
      const placeholders = selectedProviders.map(() => "?").join(", ");
      const events = this.db
        .prepare(
          dedupedEventsQuery(
            `provider IN (${placeholders}) AND status IN ('confirmed', 'tentative') AND ${SELECTED_CALENDAR_EVENT_FILTER}`
          )
        )
        .all(...selectedProviders)
        .map(stripDedupeColumn);

      return events.filter((event) => {
        const isAllDay = event.is_all_day === true || event.is_all_day === 1;
        const eventStart = parseEventTime(event.start_time, isAllDay);
        const eventEnd = parseEventTime(event.end_time, isAllDay);
        return (
          Number.isFinite(eventStart) &&
          Number.isFinite(eventEnd) &&
          eventStart < rangeEnd &&
          eventEnd > rangeStart
        );
      });
    } catch (error) {
      debugLogger.error(
        "Error getting calendar events in range",
        { error: error.message },
        "calendar"
      );
      throw error;
    }
  }

  // The stored events on the user's selected calendars that a note can link
  // to (not cancelled or declined), with its calendar's colour for the picker.
  // `endsAfter` (ISO) leaves out old rows kept only because a note links them,
  // which would otherwise grow with every linked note.
  getLinkableCalendarEvents({ endsAfter = null } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const colors = new Map(
        this.db
          .prepare(
            `SELECT 'google' AS provider, id, background_color AS color FROM google_calendars
             UNION ALL
             SELECT 'microsoft', id, background_color FROM microsoft_calendars
             UNION ALL
             SELECT 'apple', id, color FROM apple_calendars`
          )
          .all()
          .map((row) => [`${row.provider}:${row.id}`, row.color])
      );
      return this.db
        .prepare(
          dedupedEventsQuery(
            `status IN ('confirmed', 'tentative') AND ${SELECTED_CALENDAR_EVENT_FILTER}
             AND (? IS NULL OR datetime(end_time) > datetime(?))`
          )
        )
        .all(endsAfter, endsAfter)
        .filter((event) => event.self_response_status !== "declined")
        .map((row) => {
          const event = stripDedupeColumn(row);
          const color = colors.get(`${event.provider}:${event.calendar_id}`);
          return {
            ...event,
            calendar_color: /^#[0-9a-f]{6}$/i.test(color ?? "") ? color : null,
          };
        });
    } catch (error) {
      debugLogger.error(
        "Error getting linkable calendar events",
        { error: error.message },
        "calendar"
      );
      throw error;
    }
  }

  getCalendarEventById(eventId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.prepare("SELECT * FROM calendar_events WHERE id = ?").get(eventId) || null;
    } catch (error) {
      debugLogger.error("Error getting calendar event by id", { error: error.message }, "gcal");
      return null;
    }
  }

  // accountId is the account the action ran under (resolved from its
  // credential by the connector IPC), not this.activeAccountId, which lags a
  // sign-in or account switch.
  insertConnectorAction({
    id,
    accountId = null,
    connector,
    action,
    kind,
    destinationLabel = null,
    state,
    resultUrl = null,
    errorCode = null,
  }) {
    if (!this.db) throw new Error("Database not initialized");
    this.db
      .prepare(
        `INSERT INTO connector_actions
           (id, account_id, connector, action, kind, destination_label, state, result_url, error_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, accountId, connector, action, kind, destinationLabel, state, resultUrl, errorCode);
  }

  // With fromState, only a row still in that state moves, so a caller can tell
  // a durable transition (1 row) from a missing or already-moved row (0).
  updateConnectorActionState(
    id,
    { state, destinationLabel = null, resultUrl = null, errorCode = null },
    fromState = null
  ) {
    if (!this.db) throw new Error("Database not initialized");
    const guard = fromState === null ? "" : " AND state = ?";
    const params = [
      state,
      destinationLabel,
      resultUrl,
      errorCode,
      id,
      ...(fromState === null ? [] : [fromState]),
    ];
    return this.db
      .prepare(
        `UPDATE connector_actions
           SET state = ?,
               destination_label = COALESCE(?, destination_label),
               result_url = COALESCE(?, result_url),
               error_code = COALESCE(?, error_code),
               updated_at = CURRENT_TIMESTAMP
         WHERE id = ?${guard}`
      )
      .run(...params).changes;
  }

  // Receipts name the people a user wrote to, so only the account that took
  // the action sees them.
  listRecentConnectorActions(connector, limit = 10, accountId = null) {
    if (!this.db) throw new Error("Database not initialized");
    if (!accountId) return [];
    return this.db
      .prepare(
        `SELECT id, connector, action, kind,
                destination_label AS destinationLabel, state,
                result_url AS resultUrl, error_code AS errorCode,
                created_at AS createdAt
           FROM connector_actions
          WHERE connector = ? AND account_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?`
      )
      .all(connector, accountId, limit);
  }

  // A quit mid-send can't tell whether the provider acted, so committing rows
  // become unknown; pending rows were never sent. Rows without an account
  // (only pre-release builds wrote them) are listed to no one and no account
  // deletion reaches them, so they are deleted.
  reconcileInterruptedConnectorActions() {
    if (!this.db) throw new Error("Database not initialized");
    const unknown = this.db
      .prepare(
        "UPDATE connector_actions SET state = 'unknown', error_code = 'app_quit', updated_at = CURRENT_TIMESTAMP WHERE state = 'committing'"
      )
      .run().changes;
    const cancelled = this.db
      .prepare(
        "UPDATE connector_actions SET state = 'cancelled', error_code = 'app_quit', updated_at = CURRENT_TIMESTAMP WHERE state = 'pending'"
      )
      .run().changes;
    const orphaned = this.db
      .prepare("DELETE FROM connector_actions WHERE account_id IS NULL")
      .run().changes;
    return { unknown, cancelled, orphaned };
  }

  // What find_contact searches. calendar_events only holds a sync window
  // (about three days back to a month ahead), so the meetings nearest to now go
  // first, and the contacts table (every synced attendee until its last
  // source is disconnected) covers older ones, most recently seen first. Only
  // the user's own meetings count: not cancelled or declined ones, not a
  // colleague's shared Google calendar (whose people still come through
  // contacts). Contacts come only from hand-added rows and connected
  // accounts; rows older builds stored have no source and are left out.
  // excludedEmails includes the user's calendar accounts and organizer identities,
  // plus every address a stored event flags as a room or resource.
  getContactLookupSources(meetingLimit = 1000) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const meetings = this.db
        .prepare(
          `SELECT start_time, is_all_day, organizer_email, attendees
             FROM calendar_events
            WHERE (attendees IS NOT NULL OR (organizer_email IS NOT NULL AND organizer_self = 0))
              AND status IN ('confirmed', 'tentative')
              AND self_response_status != 'declined'
              AND ${SELECTED_CALENDAR_EVENT_FILTER}
              AND (provider != 'google' OR EXISTS (
                SELECT 1 FROM google_calendars
                 WHERE google_calendars.id = calendar_events.calendar_id
                   AND (google_calendars.is_primary = 1 OR google_calendars.id = google_calendars.account_email)
              ))
            ORDER BY ABS(julianday(start_time) - julianday('now')) IS NULL,
                     ABS(julianday(start_time) - julianday('now'))
            LIMIT ?`
        )
        .all(meetingLimit);
      const accounts = this.db
        .prepare(
          `SELECT 'google' AS provider, account_email FROM google_calendars
            WHERE account_email IS NOT NULL
           UNION
           SELECT 'microsoft', account_email FROM microsoft_calendars
            WHERE account_email IS NOT NULL`
        )
        .all();
      const appleConnected = Boolean(this.db.prepare("SELECT 1 FROM apple_calendars").get());
      const sources = [
        contactSource("manual"),
        ...(appleConnected ? [contactSource("apple")] : []),
        ...accounts.map((row) => contactSource(row.provider, row.account_email)),
      ];
      const contacts = this.db
        .prepare(
          `SELECT email, display_name FROM contacts
            WHERE email IN (
              SELECT email FROM contact_sources
               WHERE source IN (${sources.map(() => "?").join(", ")})
            )
            ORDER BY updated_at DESC`
        )
        .all(...sources);
      const microsoftAliases = this.db
        .prepare(
          "SELECT own_addresses FROM microsoft_calendar_tokens WHERE own_addresses IS NOT NULL"
        )
        .all()
        .flatMap((row) => JSON.parse(row.own_addresses));
      const excludedCalendarAddresses = this.db
        .prepare(
          `SELECT attendee.value ->> '$.email' AS email
             FROM calendar_events, json_each(calendar_events.attendees) AS attendee
            WHERE json_valid(calendar_events.attendees)
              AND attendee.value ->> '$.resource' = 1
            UNION
           SELECT organizer_email AS email FROM calendar_events
            WHERE organizer_self = 1 AND organizer_email IS NOT NULL`
        )
        .all()
        .map((row) => row.email);
      const excludedEmails = [
        ...accounts.map((row) => row.account_email),
        ...microsoftAliases,
        ...excludedCalendarAddresses,
      ];
      return { meetings, contacts, excludedEmails };
    } catch (error) {
      debugLogger.error("Error reading contact lookup sources", { error: error.message });
      return { meetings: [], contacts: [], excludedEmails: [] };
    }
  }

  // Join & transcribe resumes this note. Google gives every invitee's copy of an
  // event the same id, so a teammate's synced note for the meeting must never
  // match, or both apps record into one note. Ownership follows ownsNote() in
  // spacePermissions.ts, plus Personal rows synced before owners were recorded.
  getOwnNoteByCalendarEventId(eventId, { throwOnError = false } = {}) {
    // An unlinked note stores "", which must never match.
    if (!eventId) return null;
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("notes");
      return (
        this.db
          .prepare(
            `SELECT notes.* FROM notes
             JOIN spaces ON spaces.id = notes.space_id
             WHERE notes.calendar_event_id = ? AND notes.deleted_at IS NULL
               AND ${accountScope.sql}
               AND (notes.cloud_id IS NULL OR notes.owner_user_id = ?
                 OR (notes.owner_user_id IS NULL AND spaces.kind = 'private'))
             ORDER BY datetime(notes.created_at) DESC, notes.id DESC
             LIMIT 1`
          )
          .get(eventId, ...accountScope.params, this.activeAccountId) || null
      );
    } catch (error) {
      debugLogger.error(
        "Error getting note by calendar event id",
        { error: error.message },
        "notes"
      );
      if (throwOnError) throw error;
      return null;
    }
  }

  createMeetingNoteForNotification({ title, folderId, spaceId, eventId, participants }) {
    return this.db.transaction(() => {
      const existing = eventId
        ? this.getOwnNoteByCalendarEventId(eventId, { throwOnError: true })
        : null;
      if (existing) return { created: false, note: existing };
      const { note } = this.saveNote(title, "", "meeting", null, null, folderId, spaceId);
      if (!note) throw new Error("Meeting note not saved");
      if (!eventId) return { created: true, note };
      const result = this.updateNote(note.id, {
        calendar_event_id: eventId,
        ...(participants ? { participants } : {}),
      });
      if (!result.success || !result.note) throw new Error("Meeting metadata not saved");
      return { created: true, note: result.note };
    })();
  }

  // With a source (see contactSource), records that it has seen these
  // contacts.
  upsertContacts(contacts, source = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction((list) => {
        const upsert = this.db.prepare(
          "INSERT INTO contacts (email, display_name, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(email) DO UPDATE SET display_name = COALESCE(excluded.display_name, contacts.display_name), updated_at = CURRENT_TIMESTAMP"
        );
        const addSource = this.db.prepare(
          "INSERT OR IGNORE INTO contact_sources (email, source) VALUES (?, ?)"
        );
        for (const c of list) {
          if (!c.email) continue;
          const email = c.email.toLowerCase().trim();
          upsert.run(email, c.displayName || null);
          if (source) addSource.run(email, source);
        }
      });
      transaction(contacts);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error upserting contacts", { error: error.message }, "database");
      throw error;
    }
  }

  // A note participant becomes a hand-added contact only when nothing stored
  // it before: picking a synced contact from autocomplete leaves it to the
  // accounts that synced it.
  addManualContact(contact) {
    if (!this.db) throw new Error("Database not initialized");
    const email = contact.email?.toLowerCase().trim();
    const isNew =
      Boolean(email) && !this.db.prepare("SELECT 1 FROM contacts WHERE email = ?").get(email);
    return this.upsertContacts([contact], isNew ? contactSource("manual") : null);
  }

  // Hand-added contacts stay, whatever a sync says about the address.
  removeContacts(emails) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        "DELETE FROM contacts WHERE email = ? AND email NOT IN (SELECT email FROM contact_sources WHERE source = ?)"
      );
      const transaction = this.db.transaction((list) => {
        for (const email of list) stmt.run(email.toLowerCase().trim(), contactSource("manual"));
      });
      transaction(emails);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error removing contacts", { error: error.message }, "database");
      throw error;
    }
  }

  // Drops the matching sources and deletes the contacts no other source still
  // has. Rows older builds stored have no sources and stay.
  _removeContactSources(match, value) {
    this.db
      .prepare(
        `DELETE FROM contacts
          WHERE email IN (SELECT email FROM contact_sources WHERE ${match})
            AND email NOT IN (SELECT email FROM contact_sources WHERE NOT (${match}))`
      )
      .run(value, value);
    this.db.prepare(`DELETE FROM contact_sources WHERE ${match}`).run(value);
  }

  // A calendar sync's attendees. Rooms and the user's own addresses are
  // deleted rather than stored: older builds stored them, and nothing else
  // prunes this table.
  syncCalendarContacts(provider, accountEmail, contacts, notContacts) {
    if (contacts.length > 0) this.upsertContacts(contacts, contactSource(provider, accountEmail));
    if (notContacts.length > 0) this.removeContacts(notContacts);
  }

  searchContacts(query) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const pattern = `%${query || ""}%`;
      return this.db
        .prepare(
          "SELECT email, display_name, created_at, updated_at FROM contacts WHERE email LIKE ? OR display_name LIKE ? ORDER BY display_name ASC, email ASC LIMIT 20"
        )
        .all(pattern, pattern);
    } catch (error) {
      debugLogger.error("Error searching contacts", { error: error.message }, "database");
      throw error;
    }
  }

  clearGoogleCalendarData() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction(() => {
        this.db.prepare("DELETE FROM calendar_events WHERE provider = 'google'").run();
        this.db.prepare("DELETE FROM google_calendars").run();
        this.db.prepare("DELETE FROM google_calendar_tokens").run();
        this._removeContactSources("source LIKE ?", contactSource("google", "%"));
      });
      transaction();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error clearing calendar data", { error: error.message }, "gcal");
      throw error;
    }
  }

  updateCalendarSyncToken(calendarId, syncToken, expiresAt) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare(
          "UPDATE google_calendars SET sync_token = ?, sync_token_expires_at = ? WHERE id = ?"
        )
        .run(syncToken, expiresAt, calendarId);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error updating sync token", { error: error.message }, "gcal");
      throw error;
    }
  }

  removeCalendarEvents(eventIds) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const placeholders = eventIds.map(() => "?").join(", ");
      this.db.prepare(`DELETE FROM calendar_events WHERE id IN (${placeholders})`).run(...eventIds);
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error removing calendar events", { error: error.message }, "gcal");
      throw error;
    }
  }

  // A full (non-incremental) REST sync is authoritative for its calendar's
  // window: rows the provider no longer returns were deleted while no valid
  // sync token existed (e.g. the app was offline past the token TTL), so they
  // would otherwise linger and fire reminders for cancelled meetings. Rows
  // referenced by meeting notes are kept so notes retain calendar metadata.
  removeStaleCalendarEvents(provider, calendarId, freshEventIds) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const placeholders = freshEventIds.map(() => "?").join(", ");
      const freshFilter = freshEventIds.length > 0 ? `AND id NOT IN (${placeholders})` : "";
      const stale = `provider = ? AND calendar_id = ? ${freshFilter}`;
      const params = [provider, calendarId, ...freshEventIds];
      this.db.transaction(() => {
        this.db
          .prepare(
            `DELETE FROM calendar_events
           WHERE ${stale}
             AND id NOT IN (
               SELECT calendar_event_id
               FROM notes
               WHERE calendar_event_id IS NOT NULL AND deleted_at IS NULL
             )`
          )
          .run(...params);
        // A note still needs the old event title, but the provider no longer
        // vouches for its attendee list.
        this.db
          .prepare(
            `UPDATE calendar_events SET attendees_omitted = 1 WHERE ${stale} AND attendees_omitted = 0`
          )
          .run(...params);
      })();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error(
        "Error removing stale calendar events",
        { error: error.message },
        provider === "microsoft" ? "mcal" : "gcal"
      );
      throw error;
    }
  }

  removeEventsFromDeselectedCalendars(provider) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const calendarsTable = CALENDARS_TABLE_BY_PROVIDER[provider];
      if (!calendarsTable) throw new Error(`Unknown calendar provider: ${provider}`);
      this.db
        .prepare(
          `DELETE FROM calendar_events WHERE provider = ? AND calendar_id NOT IN (SELECT id FROM ${calendarsTable} WHERE is_selected = 1)`
        )
        .run(provider);
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error(
        "Error removing events from deselected calendars",
        { error: error.message },
        provider === "microsoft" ? "mcal" : "gcal"
      );
      throw error;
    }
  }

  saveMicrosoftTokens(tokens) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        `INSERT INTO microsoft_calendar_tokens (microsoft_email, access_token, refresh_token, expires_at, scope, tenant_id)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(microsoft_email) DO UPDATE SET
           access_token = excluded.access_token,
           refresh_token = excluded.refresh_token,
           expires_at = excluded.expires_at,
           scope = excluded.scope,
           tenant_id = COALESCE(excluded.tenant_id, tenant_id),
           updated_at = CURRENT_TIMESTAMP`
      );
      stmt.run(
        tokens.microsoft_email,
        tokens.access_token,
        tokens.refresh_token,
        tokens.expires_at,
        tokens.scope,
        tokens.tenant_id ?? null
      );
      return { success: true };
    } catch (error) {
      debugLogger.error("Error saving Microsoft tokens", { error: error.message }, "mcal");
      throw error;
    }
  }

  getMicrosoftTokensByEmail(email) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return (
        this.db
          .prepare("SELECT * FROM microsoft_calendar_tokens WHERE microsoft_email = ?")
          .get(email) || null
      );
    } catch (error) {
      debugLogger.error(
        "Error getting Microsoft tokens by email",
        { error: error.message },
        "mcal"
      );
      throw error;
    }
  }

  getMicrosoftAccounts() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db
        .prepare(
          "SELECT microsoft_email AS email, tenant_id AS tenantId FROM microsoft_calendar_tokens ORDER BY created_at ASC"
        )
        .all();
    } catch (error) {
      debugLogger.error("Error getting Microsoft accounts", { error: error.message }, "mcal");
      throw error;
    }
  }

  // The account's other addresses (primary SMTP address, aliases), which
  // attendee lists use instead of the sign-in name.
  saveMicrosoftOwnAddresses(email, addresses) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare("UPDATE microsoft_calendar_tokens SET own_addresses = ? WHERE microsoft_email = ?")
        .run(JSON.stringify(addresses), email);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error saving Microsoft addresses", { error: error.message }, "mcal");
      throw error;
    }
  }

  getMicrosoftOwnAddresses(email) {
    const row = this.getMicrosoftTokensByEmail(email);
    return row?.own_addresses ? JSON.parse(row.own_addresses) : [];
  }

  removeMicrosoftAccount(email) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction(() => {
        const calendarIds = this.db
          .prepare("SELECT id FROM microsoft_calendars WHERE account_email = ?")
          .all(email)
          .map((c) => c.id);
        if (calendarIds.length > 0) {
          const placeholders = calendarIds.map(() => "?").join(", ");
          this.db
            .prepare(
              `DELETE FROM calendar_events WHERE provider = 'microsoft' AND calendar_id IN (${placeholders})`
            )
            .run(...calendarIds);
        }
        this.db.prepare("DELETE FROM microsoft_calendars WHERE account_email = ?").run(email);
        this.db
          .prepare("DELETE FROM microsoft_calendar_tokens WHERE microsoft_email = ?")
          .run(email);
        this._removeContactSources("source = ?", contactSource("microsoft", email));
      });
      transaction();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error removing Microsoft account", { error: error.message }, "mcal");
      throw error;
    }
  }

  saveMicrosoftCalendars(calendars, accountEmail) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        `INSERT INTO microsoft_calendars (id, summary, background_color, account_email, is_primary)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           summary = excluded.summary,
           background_color = excluded.background_color,
           account_email = excluded.account_email,
           is_primary = excluded.is_primary`
      );
      for (const cal of calendars) {
        stmt.run(
          cal.id,
          cal.summary,
          cal.background_color || null,
          accountEmail,
          cal.is_primary ? 1 : 0
        );
      }
      return { success: true };
    } catch (error) {
      debugLogger.error("Error saving Microsoft calendars", { error: error.message }, "mcal");
      throw error;
    }
  }

  applyMicrosoftPrimaryOnlyToSelection(primaryOnly) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare(
          "UPDATE microsoft_calendars SET is_selected = CASE WHEN ? = 1 THEN is_primary ELSE 1 END"
        )
        .run(primaryOnly ? 1 : 0);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error applying primary-only selection", { error: error.message }, "mcal");
      throw error;
    }
  }

  getSelectedMicrosoftCalendars() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.prepare("SELECT * FROM microsoft_calendars WHERE is_selected = 1").all();
    } catch (error) {
      debugLogger.error(
        "Error getting selected Microsoft calendars",
        { error: error.message },
        "mcal"
      );
      throw error;
    }
  }

  updateMicrosoftCalendarSyncToken(calendarId, syncToken, expiresAt) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare(
          "UPDATE microsoft_calendars SET sync_token = ?, sync_token_expires_at = ? WHERE id = ?"
        )
        .run(syncToken, expiresAt, calendarId);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error updating sync token", { error: error.message }, "mcal");
      throw error;
    }
  }

  clearMicrosoftCalendarData() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction(() => {
        this.db.prepare("DELETE FROM calendar_events WHERE provider = 'microsoft'").run();
        this.db.prepare("DELETE FROM microsoft_calendars").run();
        this.db.prepare("DELETE FROM microsoft_calendar_tokens").run();
        this._removeContactSources("source LIKE ?", contactSource("microsoft", "%"));
      });
      transaction();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error clearing calendar data", { error: error.message }, "mcal");
      throw error;
    }
  }

  saveAppleCalendars(calendars) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction((list) => {
        // Snapshots are complete: prune calendars removed from Calendar.app,
        // upsert the rest so created_at survives.
        if (list.length === 0) {
          this.db.prepare("DELETE FROM apple_calendars").run();
          return;
        }
        const placeholders = list.map(() => "?").join(", ");
        this.db
          .prepare(`DELETE FROM apple_calendars WHERE id NOT IN (${placeholders})`)
          .run(...list.map((cal) => cal.id));

        const stmt = this.db.prepare(
          `INSERT INTO apple_calendars (id, title, color, source_name)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             color = excluded.color,
             source_name = excluded.source_name`
        );
        for (const cal of list) {
          stmt.run(cal.id, cal.title, cal.color || null, cal.source_name || null);
        }
      });
      transaction(calendars);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error saving Apple calendars", { error: error.message }, "acal");
      throw error;
    }
  }

  getAppleCalendars() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.prepare("SELECT * FROM apple_calendars").all();
    } catch (error) {
      debugLogger.error("Error getting Apple calendars", { error: error.message }, "acal");
      throw error;
    }
  }

  // Snapshots cover the full cache window, so missing unreferenced events can
  // be removed while note-linked history is retained.
  replaceAppleCalendarEvents(events) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction((list) => {
        // The helper snapshot only covers the lookback window and the future.
        // Keep older or rescheduled rows that are still referenced by meeting
        // notes so those notes retain their calendar metadata.
        this.db
          .prepare(
            `DELETE FROM calendar_events
             WHERE provider = 'apple'
               AND id NOT IN (
                 SELECT calendar_event_id
                 FROM notes
                 WHERE calendar_event_id IS NOT NULL AND deleted_at IS NULL
               )`
          )
          .run();
        this.db
          .prepare(
            "UPDATE calendar_events SET attendees_omitted = 1 WHERE provider = 'apple' AND attendees_omitted = 0"
          )
          .run();
        if (list.length > 0) this.upsertCalendarEvents(list);
      });
      transaction(events);
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error replacing Apple calendar events", { error: error.message }, "acal");
      throw error;
    }
  }

  clearAppleCalendarData() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction(() => {
        this.db.prepare("DELETE FROM calendar_events WHERE provider = 'apple'").run();
        this.db.prepare("DELETE FROM apple_calendars").run();
        this._removeContactSources("source = ?", contactSource("apple"));
      });
      transaction();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error clearing Apple calendar data", { error: error.message }, "acal");
      throw error;
    }
  }

  getMeetingsFolder(spaceId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const targetId = spaceId ?? this.getPrivateSpaceId();
      const space = this.getSpace(targetId);
      if (!space) return null;
      if (space.kind === "private") {
        const id = this._privateDefaultFolderId(targetId, space.account_id, "Meetings");
        return id == null ? null : { id };
      }
      const accountScope = this._accountScopeCondition("folders");
      return (
        this.db
          .prepare(
            `SELECT id FROM folders
             WHERE name = 'Meetings' AND is_default = 1 AND space_id = ?
               AND ${accountScope.sql}
             ORDER BY account_id IS ? DESC, id`
          )
          .get(targetId, ...accountScope.params, this.activeAccountId) || null
      );
    } catch (error) {
      debugLogger.error("Error getting meetings folder", { error: error.message }, "gcal");
      throw error;
    }
  }

  updateNoteShareState(id, { is_shared, share_token }) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(id)) return null;
      if (share_token !== undefined) {
        this.db
          .prepare("UPDATE notes SET is_shared = ?, share_token = ? WHERE id = ?")
          .run(is_shared, share_token, id);
      } else {
        this.db.prepare("UPDATE notes SET is_shared = ? WHERE id = ?").run(is_shared, id);
      }
      return this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
    } catch (error) {
      debugLogger.error("Error updating note share state", { error: error.message }, "database");
      throw error;
    }
  }

  cleanup() {
    try {
      if (this.db) {
        try {
          this.db.close();
        } catch (closeError) {
          debugLogger.error("Error closing database", { error: closeError.message }, "database");
        }
        this.db = null;
      }
      const dbPath = path.join(
        app.getPath("userData"),
        process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db"
      );
      if (fs.existsSync(dbPath)) {
        fs.unlinkSync(dbPath);
      }
    } catch (error) {
      debugLogger.error("Error deleting database file", { error: error.message }, "database");
    }
  }
  _conversationNoteScope(spaceIds) {
    const list = noteSpaceListCondition("n.space_id", spaceIds);
    return list
      ? { sql: `(n.space_id IS NULL OR ${list.sql})`, params: [list.param] }
      : { sql: "1 = 1", params: [] };
  }

  getConversationIdsInScope(spaceIds = null) {
    try {
      const scope = this._ownedRowScope("agent_conversations", "c");
      const noteScope = this._accountScopeCondition("n");
      const list = this._conversationNoteScope(spaceIds);
      return this.db
        .prepare(
          `SELECT c.id FROM agent_conversations c
        LEFT JOIN notes n ON n.id = c.note_id AND ${noteScope.sql}
        WHERE c.deleted_at IS NULL AND c.archived_at IS NULL
          AND c.space_id IS NULL AND c.folder_id IS NULL AND ${scope.sql} AND ${list.sql}`
        )
        .all(...noteScope.params, ...scope.params, ...list.params)
        .map((row) => row.id);
    } catch (error) {
      debugLogger.error(
        "Error getting conversation ids in scope",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  getAgentConversationsWithPreview(
    limit = 50,
    offset = 0,
    includeArchived = false,
    spaceIds = null
  ) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._ownedRowScope("agent_conversations", "c");
      const archiveFilter = includeArchived
        ? `WHERE c.archived_at IS NOT NULL AND c.deleted_at IS NULL AND c.space_id IS NULL AND c.folder_id IS NULL AND ${scope.sql}`
        : `WHERE c.archived_at IS NULL AND c.deleted_at IS NULL AND c.space_id IS NULL AND c.folder_id IS NULL AND ${scope.sql}`;
      // Only a note the active account can open names a chat's source.
      const noteScope = this._accountScopeCondition("n");
      const list = this._conversationNoteScope(spaceIds);
      return this.db
        .prepare(
          `SELECT c.id, c.title, c.created_at, c.updated_at, c.archived_at, c.cloud_id,
            c.parent_conversation_id,
            c.note_id, n.title AS note_title, n.deleted_at AS note_deleted_at,
            n.space_id AS note_space_id,
            COUNT(DISTINCT m.id) AS message_count
          FROM agent_conversations c
          LEFT JOIN agent_messages m ON m.conversation_id = c.id
          LEFT JOIN notes n ON n.id = c.note_id AND ${noteScope.sql}
          ${archiveFilter} AND ${list.sql}
          GROUP BY c.id
          ORDER BY datetime(c.updated_at) DESC
          LIMIT ? OFFSET ?`
        )
        .all(...noteScope.params, ...scope.params, ...list.params, limit, offset)
        .map((chat) => this._chatPreview(chat));
    } catch (error) {
      debugLogger.error(
        "Error getting agent conversations with preview",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  _chatPreview(chat) {
    const last = this._orderedMessages(
      chat.id,
      "id,client_message_id,predecessor_client_id,created_at"
    ).at(-1);
    const row =
      last && this.db.prepare("SELECT content,role FROM agent_messages WHERE id=?").get(last.id);
    return { ...chat, last_message: row?.content ?? null, last_message_role: row?.role ?? null };
  }

  searchAgentConversations(query, limit = 20, spaceIds = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const pattern = `%${query}%`;
      const scope = this._ownedRowScope("agent_conversations", "c");
      const noteScope = this._accountScopeCondition("n");
      const list = this._conversationNoteScope(spaceIds);
      return this.db
        .prepare(
          `SELECT DISTINCT c.id, c.title, c.created_at, c.updated_at, c.archived_at, c.cloud_id,
            c.parent_conversation_id,
            c.note_id, n.title AS note_title, n.deleted_at AS note_deleted_at,
            n.space_id AS note_space_id,
            COUNT(DISTINCT m.id) AS message_count
          FROM agent_conversations c
          LEFT JOIN agent_messages m ON m.conversation_id = c.id
          LEFT JOIN agent_messages ms ON ms.conversation_id = c.id
          LEFT JOIN notes n ON n.id = c.note_id AND ${noteScope.sql}
          WHERE c.archived_at IS NULL AND c.deleted_at IS NULL
            AND c.space_id IS NULL AND c.folder_id IS NULL
            AND ${scope.sql} AND ${list.sql}
            AND (c.title LIKE ? OR ms.content LIKE ?)
          GROUP BY c.id
          ORDER BY datetime(c.updated_at) DESC
          LIMIT ?`
        )
        .all(...noteScope.params, ...scope.params, ...list.params, pattern, pattern, limit)
        .map((chat) => this._chatPreview(chat));
    } catch (error) {
      debugLogger.error(
        "Error searching agent conversations",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  archiveAgentConversation(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._ownedRowScope("agent_conversations");
      const result = this.db
        .prepare(
          `UPDATE agent_conversations SET archived_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL AND ${scope.sql}`
        )
        .run(id, ...scope.params);
      return { success: result.changes > 0 };
    } catch (error) {
      debugLogger.error("Error archiving agent conversation", { error: error.message }, "database");
      throw error;
    }
  }

  unarchiveAgentConversation(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._ownedRowScope("agent_conversations");
      const result = this.db
        .prepare(
          `UPDATE agent_conversations SET archived_at = NULL WHERE id = ? AND deleted_at IS NULL AND ${scope.sql}`
        )
        .run(id, ...scope.params);
      return { success: result.changes > 0 };
    } catch (error) {
      debugLogger.error(
        "Error unarchiving agent conversation",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  _normalizeEmail(email) {
    const trimmed = (email || "").trim().toLowerCase();
    return trimmed || null;
  }

  _personByLegacyProfile(profileId) {
    if (profileId == null) return null;
    return (
      this.db
        .prepare("SELECT * FROM people WHERE legacy_profile_id = ? AND deleted_at IS NULL")
        .get(profileId) || null
    );
  }

  // A room address never inserts a person. It may still be linked to one that
  // already exists. A stale legacy profile id does not rename some other person.
  _syncPersonForProfile(profile, email, source = "profile") {
    if (!profile) return null;
    const normalized = this._normalizeEmail(email);
    const person = this._personByLegacyProfile(profile.id);
    if (!person) {
      if (normalized && isRoomContact({ email: normalized, source })) return null;
      return this.createPerson({
        displayName: profile.display_name,
        email: normalized,
        source,
        legacyProfileId: profile.id,
      });
    }
    if (profile.display_name && profile.display_name !== person.display_name) {
      this.db
        .prepare("UPDATE people SET display_name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(profile.display_name, person.id);
    }
    if (normalized) this.linkPersonInviteContact(person.id, normalized, source);
    return this.db.prepare("SELECT * FROM people WHERE id = ?").get(person.id);
  }

  createPerson({
    id,
    displayName,
    email,
    source = "",
    legacyProfileId = null,
    resource = false,
  } = {}) {
    if (!this.db) throw new Error("Database not initialized");
    const normalized = this._normalizeEmail(email);
    if (normalized && isRoomContact({ email: normalized, source, resource })) {
      return null;
    }
    const name = typeof displayName === "string" ? displayName.trim() : "";
    if (!name) return null;
    if (legacyProfileId != null) {
      const taken = this._personByLegacyProfile(legacyProfileId);
      if (taken) return taken;
    }
    const personId = id || randomUUID();
    if (!isPersonId(personId)) throw new Error("person id must be a UUID");
    this.db
      .prepare(
        `INSERT INTO people (id, display_name, account_id, legacy_profile_id)
         VALUES (?, ?, ?, ?)`
      )
      .run(personId, name, this.activeAccountId ?? null, legacyProfileId);
    if (normalized) this.linkPersonInviteContact(personId, normalized, source);
    return this.db.prepare("SELECT * FROM people WHERE id = ?").get(personId);
  }

  linkPersonInviteContact(personId, email, source = "") {
    if (!this.db) throw new Error("Database not initialized");
    const normalized = this._normalizeEmail(email);
    if (!normalized || !personId) return null;
    const person = this.db
      .prepare("SELECT id FROM people WHERE id = ? AND deleted_at IS NULL")
      .get(personId);
    if (!person) return null;
    this.db
      .prepare(
        `INSERT INTO person_invite_contacts (person_id, email, source)
         VALUES (?, ?, ?)
         ON CONFLICT(person_id, email) DO UPDATE SET
           source = excluded.source,
           last_seen = CURRENT_TIMESTAMP`
      )
      .run(personId, normalized, source || "");
    return this.db.prepare("SELECT * FROM people WHERE id = ?").get(personId);
  }

  listPeople() {
    if (!this.db) throw new Error("Database not initialized");
    const scope = this._ownedRowScope("people");
    return this.db
      .prepare(
        `SELECT id, display_name, account_id, legacy_profile_id, created_at, updated_at
         FROM people
         WHERE deleted_at IS NULL AND ${scope.sql}
         ORDER BY created_at, id`
      )
      .all(...scope.params);
  }

  listPersonInviteLinks() {
    if (!this.db) throw new Error("Database not initialized");
    const scope = this._ownedRowScope("people");
    return this.db
      .prepare(
        `SELECT person_invite_contacts.person_id AS personId, person_invite_contacts.email AS email
         FROM person_invite_contacts
         JOIN people ON people.id = person_invite_contacts.person_id
         WHERE people.deleted_at IS NULL AND ${scope.sql}`
      )
      .all(...scope.params);
  }

  preferredPeopleForInvite(inviteContacts) {
    return preferredPersonIdsForInvite(inviteContacts, this.listPersonInviteLinks());
  }

  // How many people share each invite address. A count above one is a
  // household or other shared inbox, not one person's address.
  emailShareCounts() {
    if (!this.db) throw new Error("Database not initialized");
    const scope = this._ownedRowScope("people");
    const rows = this.db
      .prepare(
        `SELECT person_invite_contacts.email AS email, COUNT(*) AS n
         FROM person_invite_contacts
         JOIN people ON people.id = person_invite_contacts.person_id
         WHERE people.deleted_at IS NULL AND ${scope.sql}
         GROUP BY person_invite_contacts.email`
      )
      .all(...scope.params);
    return new Map(rows.map((row) => [row.email, row.n]));
  }

  _peopleLinkedToEmail(email) {
    const normalized = this._normalizeEmail(email);
    if (!normalized) return [];
    const scope = this._ownedRowScope("people", "people");
    return this.db
      .prepare(
        `SELECT people.*
         FROM people
         JOIN person_invite_contacts ON person_invite_contacts.person_id = people.id
         WHERE person_invite_contacts.email = ?
           AND people.deleted_at IS NULL
           AND ${scope.sql}
         ORDER BY people.created_at, people.id`
      )
      .all(normalized, ...scope.params);
  }

  // No explicit profile id. Reuse a profile only when this email already links
  // exactly one person with the same display name, compared trimmed and
  // case-insensitively. A different name never reuses that person, even when
  // they have no voice yet, so household members who share an address stay
  // distinct people and their embeddings are never blended. Two name matches,
  // or a room address, return null and the caller creates a new person. A
  // stale explicit id must not call this.
  _resolveReusableSpeakerProfile(name, email) {
    const normalized = this._normalizeEmail(email);
    const displayName = typeof name === "string" ? name.trim() : "";
    if (!normalized || !displayName) return null;
    if (isRoomContact({ email: normalized, source: "profile" })) return null;
    const wanted = displayName.toLowerCase();
    const named = this._peopleLinkedToEmail(normalized).filter(
      (person) => (person.display_name || "").trim().toLowerCase() === wanted
    );
    if (named.length !== 1) return null;
    const person = named[0];
    const profile = person.legacy_profile_id
      ? this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(person.legacy_profile_id)
      : null;
    return { profile: profile || null, person };
  }

  // A typed name has no profile id. Reuse one person when the email and name
  // already agree, or when the name alone matches exactly one person. Anything
  // else is a new person: a missing id must not rename the profile auto-match
  // already attached.
  _resolveSpeakerTargetByName(displayName, email) {
    const reusable = this._resolveReusableSpeakerProfile(displayName, email);
    if (reusable?.person) return reusable;
    if (this._normalizeEmail(email)) return null;
    const wanted = typeof displayName === "string" ? displayName.trim().toLowerCase() : "";
    if (!wanted) return null;
    const scope = this._ownedRowScope("people");
    const named = this.db
      .prepare(
        `SELECT * FROM people
         WHERE deleted_at IS NULL AND ${scope.sql}
         ORDER BY created_at, id`
      )
      .all(...scope.params)
      .filter((person) => (person.display_name || "").trim().toLowerCase() === wanted);
    if (named.length !== 1) return null;
    const person = named[0];
    const profile = person.legacy_profile_id
      ? this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(person.legacy_profile_id)
      : null;
    return { profile: profile || null, person };
  }

  // The new profile belongs to this person, who had no voice yet. A person
  // who already has a profile is left alone; the new voice stays separate.
  _claimPersonProfile(person, profile) {
    if (!person || person.legacy_profile_id != null || !profile) return;
    this.db
      .prepare(
        `UPDATE people SET legacy_profile_id = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND legacy_profile_id IS NULL AND deleted_at IS NULL`
      )
      .run(profile.id, person.id);
  }

  _unlinkProfileSourcedEmail(profileId, email) {
    const person = this._personByLegacyProfile(profileId);
    const normalized = this._normalizeEmail(email);
    if (!person || !normalized) return;
    this.db
      .prepare(
        `DELETE FROM person_invite_contacts
         WHERE person_id = ? AND email = ? AND source = 'profile'`
      )
      .run(person.id, normalized);
  }

  // Identity is the explicit profile id. A missing or stale id does not fall
  // through to email or display name, which used to blend two people and
  // rename whoever happened to match. With no id at all, a profile is reused
  // only when exactly one person linked to the email has the same display name.
  _findSpeakerProfile(profileId) {
    if (profileId == null || profileId === "") return null;
    return this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId) || null;
  }

  // A label with no voice to learn from (the note predates the current
  // embeddings, or was never diarized) can't create a profile, which needs an
  // embedding. It attaches an email only to the profile id the caller named.
  linkSpeakerProfile(_name, email, profileId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const existing = this._findSpeakerProfile(profileId);
      const normalizedEmail = this._normalizeEmail(email);
      if (
        !existing ||
        !normalizedEmail ||
        normalizedEmail === this._normalizeEmail(existing.email)
      ) {
        return existing;
      }
      return this.attachEmailToProfile(existing.id, normalizedEmail);
    } catch (error) {
      debugLogger.error("Error linking speaker profile", { error: error.message }, "database");
      throw error;
    }
  }

  upsertSpeakerProfile(name, email, embeddingBuffer, profileId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const normalizedEmail = this._normalizeEmail(email);
      const explicitId = profileId != null && profileId !== "";
      let existing = this._findSpeakerProfile(profileId);
      let claimPerson = null;
      if (!existing && !explicitId) {
        const resolved = this._resolveReusableSpeakerProfile(name, normalizedEmail);
        if (resolved?.profile) existing = resolved.profile;
        else if (resolved?.person) claimPerson = resolved.person;
      }
      if (existing) {
        const incoming = new Float32Array(
          embeddingBuffer.buffer,
          embeddingBuffer.byteOffset,
          embeddingBuffer.byteLength / 4
        );
        // A stored embedding from an older feature-extraction version lives in an
        // incompatible space, so blending it with a current one is meaningless.
        // Re-enroll by replacing it outright and restarting the running average.
        const staleSpace = existing.embedding_version !== EMBEDDING_VERSION;
        let updatedBuf;
        let sampleCountExpr;
        if (staleSpace) {
          updatedBuf = Buffer.from(incoming.buffer, incoming.byteOffset, incoming.byteLength);
          sampleCountExpr = "1";
        } else {
          const stored = new Float32Array(
            existing.embedding.buffer,
            existing.embedding.byteOffset,
            existing.embedding.byteLength / 4
          );
          const updated = new Float32Array(stored.length);
          for (let i = 0; i < stored.length; i++) {
            updated[i] = 0.3 * incoming[i] + 0.7 * stored[i];
          }
          updatedBuf = Buffer.from(updated.buffer);
          sampleCountExpr = "sample_count + 1";
        }
        const finalEmail = normalizedEmail || existing.email || null;
        this.db
          .prepare(
            `UPDATE speaker_profiles SET display_name = ?, email = ?, embedding = ?, embedding_version = ?, sample_count = ${sampleCountExpr}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
          )
          .run(name, finalEmail, updatedBuf, EMBEDDING_VERSION, existing.id);
        const resolved = this.db
          .prepare("SELECT * FROM speaker_profiles WHERE id = ?")
          .get(existing.id);
        this._syncPersonForProfile(resolved, normalizedEmail, "profile");
        return resolved;
      }
      const result = this.db
        .prepare(
          "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version) VALUES (?, ?, ?, ?)"
        )
        .run(name, normalizedEmail, embeddingBuffer, EMBEDDING_VERSION);
      const created = this.db
        .prepare("SELECT * FROM speaker_profiles WHERE id = ?")
        .get(result.lastInsertRowid);
      if (claimPerson) this._claimPersonProfile(claimPerson, created);
      this._syncPersonForProfile(created, normalizedEmail, "profile");
      return created;
    } catch (error) {
      debugLogger.error("Error upserting speaker profile", { error: error.message }, "database");
      throw error;
    }
  }

  attachEmailToProfile(profileId, email) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const normalizedEmail = this._normalizeEmail(email);
      const profile = this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId);
      if (!profile) throw new Error(`Speaker profile ${profileId} not found`);

      if (!normalizedEmail) {
        const previousEmail = profile.email;
        this.db
          .prepare(
            "UPDATE speaker_profiles SET email = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
          )
          .run(profileId);
        this._unlinkProfileSourcedEmail(profileId, previousEmail);
        return this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId);
      }

      this.db
        .prepare(
          "UPDATE speaker_profiles SET email = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        )
        .run(normalizedEmail, profileId);
      const updated = this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId);
      this._syncPersonForProfile(updated, normalizedEmail, "profile");
      return updated;
    } catch (error) {
      debugLogger.error(
        "Error attaching email to speaker profile",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  // Not used for email or display-name collisions. Combining two people on
  // purpose is deferred (epic #73). Lookup, upsert, and attach must not call this.
  mergeSpeakerProfiles(a, b) {
    const winner = (a.sample_count || 0) >= (b.sample_count || 0) ? a : b;
    const loser = winner === a ? b : a;

    const toF32 = (p) =>
      new Float32Array(p.embedding.buffer, p.embedding.byteOffset, p.embedding.byteLength / 4);
    const f32ToBuf = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);

    const wSamples = winner.sample_count || 1;
    const lSamples = loser.sample_count || 1;
    const total = wSamples + lSamples;

    const winnerCurrent = winner.embedding_version === EMBEDDING_VERSION;
    const loserCurrent = loser.embedding_version === EMBEDDING_VERSION;

    // Identity (name/email/mappings) always merges; the embedding must never be
    // blended across feature-extraction versions, so only combine same-space
    // vectors and otherwise keep whichever one is current.
    let finalEmbeddingBuf;
    let finalVersion;
    let finalSampleCount;
    if (winnerCurrent && loserCurrent) {
      const winnerEmb = toF32(winner);
      const loserEmb = toF32(loser);
      const blended = new Float32Array(winnerEmb.length);
      for (let i = 0; i < winnerEmb.length; i++) {
        blended[i] = (winnerEmb[i] * wSamples + loserEmb[i] * lSamples) / total;
      }
      finalEmbeddingBuf = Buffer.from(blended.buffer);
      finalVersion = EMBEDDING_VERSION;
      finalSampleCount = total;
    } else if (winnerCurrent || loserCurrent) {
      const keep = winnerCurrent ? winner : loser;
      finalEmbeddingBuf = f32ToBuf(toF32(keep));
      finalVersion = EMBEDDING_VERSION;
      finalSampleCount = keep.sample_count || 1;
    } else {
      // Both stale: keep a valid blob but leave it marked stale for re-enrollment.
      finalEmbeddingBuf = f32ToBuf(toF32(winner));
      finalVersion = winner.embedding_version ?? null;
      finalSampleCount = total;
    }

    const finalEmail = winner.email || loser.email || null;
    const finalName = winner.display_name || loser.display_name;

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE speaker_profiles SET display_name = ?, email = ?, embedding = ?, embedding_version = ?, sample_count = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        )
        .run(finalName, finalEmail, finalEmbeddingBuf, finalVersion, finalSampleCount, winner.id);
      this.db
        .prepare(
          "UPDATE speaker_mappings SET profile_id = ?, display_name = ? WHERE profile_id = ?"
        )
        .run(winner.id, finalName, loser.id);
      this.db.prepare("DELETE FROM speaker_profiles WHERE id = ?").run(loser.id);
    });
    tx();

    return this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(winner.id);
  }

  getSpeakerProfiles(includeEmbedding = false) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // Embeddings are only returned for auto-matching, so restrict them to the
      // current feature-extraction version. Legacy-space embeddings would produce
      // meaningless cosine scores; the profile survives (name/email) and is matched
      // again once re-enrolled. The name-only listing keeps every profile.
      const query = includeEmbedding
        ? "SELECT * FROM speaker_profiles WHERE embedding_version = ?"
        : `SELECT id, display_name, email, sample_count, created_at, updated_at
           FROM speaker_profiles`;
      const stmt = this.db.prepare(query);
      return includeEmbedding ? stmt.all(EMBEDDING_VERSION) : stmt.all();
    } catch (error) {
      debugLogger.error("Error getting speaker profiles", { error: error.message }, "database");
      throw error;
    }
  }

  setSpeakerMapping(noteId, speakerId, profileId, displayName) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return { success: false, error: "Note not found" };
      this.db
        .prepare(
          "INSERT OR REPLACE INTO speaker_mappings (note_id, speaker_id, profile_id, display_name) VALUES (?, ?, ?, ?)"
        )
        .run(noteId, speakerId, profileId, displayName);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error setting speaker mapping", { error: error.message }, "database");
      throw error;
    }
  }

  remapSpeakers(noteId, changes) {
    // Live and offline clusters share ids. Remove all old keys before writing
    // destinations so swaps and longer cycles survive reconciliation.
    this.db.transaction(() => {
      for (const { previousId, speakerId } of changes) {
        if (previousId !== speakerId) this.removeSpeakerMapping(noteId, previousId);
      }
      for (const { speakerId, profileId, displayName } of changes) {
        this.setSpeakerMapping(noteId, speakerId, profileId, displayName);
      }
    })();
  }

  getSpeakerMappings(noteId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return [];
      return this.db.prepare("SELECT * FROM speaker_mappings WHERE note_id = ?").all(noteId);
    } catch (error) {
      debugLogger.error("Error getting speaker mappings", { error: error.message }, "database");
      throw error;
    }
  }

  saveNoteSpeakerEmbeddings(noteId, embeddings) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return { success: false, error: "Note not found" };
      const transaction = this.db.transaction((entries) => {
        const stmt = this.db.prepare(
          "INSERT OR REPLACE INTO note_speaker_embeddings (note_id, speaker_id, embedding, embedding_version) VALUES (?, ?, ?, ?)"
        );
        for (const [speakerId, buffer] of entries) {
          stmt.run(noteId, speakerId, buffer, EMBEDDING_VERSION);
        }
      });
      transaction(Object.entries(embeddings));
      return { success: true };
    } catch (error) {
      debugLogger.error(
        "Error saving note speaker embeddings",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  // Replaces this session's evidence. An empty list is a no-op so a failed
  // extract does not wipe a capture that already landed. Cluster id is stored
  // and is not the key.
  replaceVoiceEvidence(noteId, sessionId, records) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return { success: false, error: "Note not found" };
      const session = sessionId == null ? "" : String(sessionId).slice(0, 128);
      const rows = Array.isArray(records) ? records : [];
      if (rows.length === 0) return { success: true, count: 0 };
      const insert = this.db.prepare(
        `INSERT INTO voice_evidence (
           id, note_id, session_id, start_ms, end_ms, cluster_id, embedding, embedding_version,
           anchor_ms, source
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const count = this.db.transaction(() => {
        this.db
          .prepare("DELETE FROM voice_evidence WHERE note_id = ? AND session_id = ?")
          .run(noteId, session);
        let written = 0;
        for (const record of rows) {
          if (!record || record.noteId !== noteId || String(record.sessionId) !== session) continue;
          if (!Buffer.isBuffer(record.embedding) || record.embedding.length === 0) continue;
          const source =
            record.source === "mic" || record.source === "system" || record.source === "upload"
              ? record.source
              : "upload";
          insert.run(
            record.id,
            noteId,
            session,
            record.startMs,
            record.endMs,
            record.clusterId,
            record.embedding,
            record.embeddingVersion,
            Number.isInteger(record.anchorMs) ? record.anchorMs : null,
            source
          );
          written += 1;
        }
        return written;
      })();
      const saved = { success: true, count };
      try {
        this.settlePendingSpeakerCorrections(noteId);
      } catch (error) {
        debugLogger.warn(
          "Pending speaker correction was not trained",
          { error: error.message },
          "speaker"
        );
      }
      return saved;
    } catch (error) {
      debugLogger.error("Error saving voice evidence", { error: error.message }, "database");
      throw error;
    }
  }

  // Every evidence row still on the note, including after a soft delete, so
  // undelete can match again. Hard purge removes the rows with the note.
  listVoiceEvidence(noteId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return [];
      return this.db
        .prepare(
          `SELECT id, note_id, session_id, start_ms, end_ms, cluster_id, embedding,
                  embedding_version, anchor_ms, source
           FROM voice_evidence WHERE note_id = ? ORDER BY start_ms, id`
        )
        .all(noteId);
    } catch (error) {
      debugLogger.error("Error reading voice evidence", { error: error.message }, "database");
      throw error;
    }
  }

  // Soft-deleted notes contribute nothing. Matching (#76) reads this, not
  // listVoiceEvidence.
  listMatchableVoiceEvidence(noteId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const note = this.getNote(noteId);
      if (!note || note.deleted_at) return [];
      return this.listVoiceEvidence(noteId);
    } catch (error) {
      debugLogger.error(
        "Error reading matchable voice evidence",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  getNoteSpeakerEmbeddings(noteId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return [];
      // Only expose embeddings from the current feature-extraction version; older
      // ones live in an incompatible space and must not seed profiles or matches.
      return this.db
        .prepare(
          "SELECT * FROM note_speaker_embeddings WHERE note_id = ? AND embedding_version = ?"
        )
        .all(noteId, EMBEDDING_VERSION);
    } catch (error) {
      debugLogger.error(
        "Error getting note speaker embeddings",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  getNoteByClientId(clientNoteId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("n");
      return (
        this.db
          .prepare(
            `SELECT n.*, ${NOTE_FOLDER_DELETE_PENDING_SQL}
             FROM notes n
             WHERE n.client_note_id = ? AND ${accountScope.sql}`
          )
          .get(clientNoteId, ...accountScope.params) || null
      );
    } catch (error) {
      debugLogger.error("Error getting note by client id", { error: error.message }, "database");
      throw error;
    }
  }

  // A copy of a cloud row that had no client id when it was pulled sits under a
  // key of its own, so the cloud id finds what the key misses. A key held for
  // another cloud row is not a match: acting on it would delete the wrong note.
  getNoteForCloudRow(clientNoteId, cloudId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const byKey = clientNoteId ? this.getNoteByClientId(clientNoteId) : null;
      if (byKey && (!byKey.cloud_id || byKey.cloud_id === cloudId)) return byKey;
      return this._getNoteByCloudId(cloudId);
    } catch (error) {
      debugLogger.error("Error getting note for cloud row", { error: error.message }, "database");
      throw error;
    }
  }

  _getNoteByCloudId(cloudId) {
    const accountScope = this._accountScopeCondition("n");
    return (
      this.db
        .prepare(
          `SELECT n.*, ${NOTE_FOLDER_DELETE_PENDING_SQL}
           FROM notes n
           WHERE n.cloud_id = ? AND ${accountScope.sql}
           ORDER BY n.deleted_at IS NOT NULL, n.id
           LIMIT 1`
        )
        .get(cloudId, ...accountScope.params) || null
    );
  }

  _protectSyncIdentity(entity, localId) {
    if (!require("./sync/journal").isProtectedMember(this.db, entity, localId)) return false;
    debugLogger.debug("Preserving sync member identity", { entity, localId }, "database");
    return true;
  }

  // Older releases stored a new row each time a pull carried a cloud note with
  // no client id. Every copy still writes to that one cloud note, so deleting
  // any of them deletes it everywhere. Pending metadata keeps its original
  // cloud identity; otherwise the copy nearest the cloud's current state wins.
  // Never mix copies: stale text under a current base could overwrite the cloud.
  // Other distinct pending edits become notes of their own. Copies a folder
  // delete or unresolved create still owns wait for a later launch. Returns
  // the removed note ids.
  mergeDuplicateCloudNotes(removedNotes = []) {
    if (!this.db) throw new Error("Database not initialized");
    const cloudIds = this.db
      .prepare(
        "SELECT cloud_id FROM notes WHERE cloud_id IS NOT NULL GROUP BY cloud_id HAVING COUNT(*) > 1"
      )
      .pluck()
      .all();
    const removedIds = [];
    if (cloudIds.length === 0) return removedIds;

    const readCopies = this.db.prepare(
      `SELECT n.*, ${NOTE_FOLDER_DELETE_PENDING_SQL} FROM notes n WHERE n.cloud_id = ?`
    );
    const spaceOf = this.db.prepare("SELECT kind, workspace_id FROM spaces WHERE id = ?");
    const moveConversations = this.db.prepare(
      "UPDATE agent_conversations SET note_id = ? WHERE note_id = ?"
    );
    // Startup merges run before account restoration, so use the same unscoped
    // access as readCopies rather than the account-filtered public getter.
    const readSpeakerMappings = this.db.prepare(
      "SELECT speaker_id, display_name FROM speaker_mappings WHERE note_id = ?"
    );
    const moveSpeakerMappings = this.db.prepare(
      "UPDATE OR IGNORE speaker_mappings SET note_id = ? WHERE note_id = ?"
    );
    const moveSpeakerEmbeddings = this.db.prepare(
      "UPDATE OR IGNORE note_speaker_embeddings SET note_id = ? WHERE note_id = ?"
    );
    // Same UUIDs, moved onto the surviving row. Not a copy.
    const moveVoiceEvidence = this._hasVoiceEvidenceTable()
      ? this.db.prepare("UPDATE voice_evidence SET note_id = ? WHERE note_id = ?")
      : null;
    const deleteNote = this.db.prepare("DELETE FROM notes WHERE id = ?");
    const detachNote = this.db.prepare(
      "UPDATE notes SET space_id = ?, folder_id = ?, client_note_id = ?, account_id = COALESCE(account_id, ?), cloud_id = NULL, cloud_updated_at = NULL, cloud_revision = NULL, cloud_create_attempted = 0, owner_user_id = NULL, updated_by_user_id = NULL, sync_status = 'pending', left_team = 0, is_shared = 0, share_token = NULL WHERE id = ?"
    );
    const detachConversations = this.db.prepare(
      "UPDATE agent_conversations SET space_id = NULL, folder_id = NULL WHERE note_id = ?"
    );
    const updateKept = this.db.prepare(
      `UPDATE notes SET account_id = COALESCE(account_id, ?), is_shared = ?, share_token = ?,
         sync_status = ? WHERE id = ?`
    );

    const isDirty = (note) => note.sync_status !== "synced";
    const instant = (value) => Date.parse(String(value).replace(" ", "T").replace(/Z?$/, "Z")) || 0;
    const preference = (a, b) =>
      (b.cloud_revision ?? -1) - (a.cloud_revision ?? -1) ||
      instant(b.cloud_updated_at) - instant(a.cloud_updated_at) ||
      isDirty(b) - isDirty(a) ||
      instant(b.updated_at) - instant(a.updated_at) ||
      a.id - b.id;
    const text = (value) => (value ?? "").trim();
    const TEXT_FIELDS = ["content", "enhanced_content", "transcript"];
    const METADATA_FIELDS = [
      ...SUMMARY_METADATA,
      "note_type",
      "source_file",
      "audio_duration_seconds",
      "folder_id",
      "space_id",
      "left_team",
      "calendar_event_id",
      "participants",
      "people_present",
      "diarization_enabled",
      "expected_speaker_count",
    ];
    const sameText = (a, b) =>
      ["title", ...TEXT_FIELDS].every((field) => text(a[field]) === text(b[field]));
    const sameMetadata = (a, b) => METADATA_FIELDS.every((field) => a[field] === b[field]);
    // Text the kept copy doesn't have, blank copies aside. A blank on the kept
    // copy may be a clear the cloud recorded or may not; only its own pending
    // clear is certain.
    const fillsBlank = (note, kept) =>
      TEXT_FIELDS.some(
        (field) => text(note[field]) && !text(kept[field]) && !kept[`${field}_sync_operation`]
      );
    const holdsEdit = (note, kept) =>
      ["title", ...TEXT_FIELDS].some(
        (field) => text(note[field]) && text(note[field]) !== text(kept[field])
      ) || !sameMetadata(note, kept);
    const soleSpaceAccount = this.db
      .prepare("SELECT account_id FROM space_accounts WHERE space_id = ?")
      .pluck();

    const merge = this.db.transaction((copies, account) => {
      const sorted = copies.toSorted(preference);
      const preferred = sorted.find((note) => !note.deleted_at) ?? sorted[0];
      // A pending move or metadata edit still targets the original cloud row.
      // Keep that complete snapshot with its own base so conflict resolution
      // can settle it. Multiple linked copies would make Refresh hit a sibling.
      const metadataDiffers = sorted.some(
        (note) => !note.deleted_at && !sameMetadata(note, preferred)
      );
      const pendingMetadata = sorted.filter(
        (note) =>
          !note.deleted_at &&
          isDirty(note) &&
          ((note.id === preferred.id && metadataDiffers) || !sameMetadata(note, preferred))
      );
      const kept =
        pendingMetadata.find((note) => note.left_team) ?? pendingMetadata[0] ?? preferred;
      // The share lives only on this device, and its token can't be fetched again.
      const shared = sorted.find((note) => note.share_token) ?? kept;
      const ownNotes = [kept];
      const removed = [];
      // Clean copies are past versions of one cloud note, so the newest stands in
      // for the rest; a note per version would flood the list.
      let keptCleanText = false;
      for (const note of sorted) {
        if (note.id === kept.id || this._protectSyncIdentity("note", note.id)) continue;
        const preserveCopy =
          !note.deleted_at &&
          !ownNotes.some((other) => sameText(note, other) && sameMetadata(note, other)) &&
          (isDirty(note) ? holdsEdit(note, kept) : !keptCleanText && fillsBlank(note, kept));
        if (preserveCopy) {
          if (!isDirty(note)) keptCleanText = true;
          const space = spaceOf.get(note.space_id);
          const inTeam = space?.kind === "team";
          const spaceAccounts = inTeam ? soleSpaceAccount.all(note.space_id) : [];
          const owner = account ?? (spaceAccounts.length === 1 ? spaceAccounts[0] : null);
          // A team note's other edit becomes its owner's own note, in that
          // owner's Private for the teamspace's workspace.
          detachNote.run(
            inTeam ? this._detachedPrivateSpaceId(space.workspace_id, owner) : note.space_id,
            inTeam ? null : note.folder_id,
            randomUUID(),
            owner,
            note.id
          );
          if (inTeam) detachConversations.run(note.id);
          ownNotes.push(note);
          continue;
        }
        moveConversations.run(kept.id, note.id);
        // A chat following its note across spaces must not keep the old scope:
        // tearing that space down would retire it.
        if (note.space_id !== kept.space_id) detachConversations.run(kept.id);
        // Read before they move to the kept copy, so the merged copy's old
        // transcript file can still be checked against what it said.
        const speakerMappings = Object.fromEntries(
          readSpeakerMappings.all(note.id).map((row) => [row.speaker_id, row.display_name])
        );
        moveSpeakerMappings.run(kept.id, note.id);
        moveSpeakerEmbeddings.run(kept.id, note.id);
        if (moveVoiceEvidence) moveVoiceEvidence.run(kept.id, note.id);
        this._deleteSpeakerRowsForNotes("SELECT id FROM notes WHERE id = ?", note.id);
        // An equivalent copy may also be a detached distinct edit. Follow
        // that surviving edit when present.
        const equivalent =
          ownNotes.find((row) => sameText(row, note) && sameMetadata(row, note)) ?? kept;
        this.db
          .prepare(
            "UPDATE tutorial_publications SET note_id = ?, owner_account_id = COALESCE(owner_account_id, ?) WHERE note_id = ?"
          )
          .run(equivalent.id, account, note.id);
        deleteNote.run(note.id);
        removed.push({ ...note, speakerMappings });
      }
      updateKept.run(
        account,
        kept.is_shared || (shared.share_token ? 1 : 0),
        kept.share_token ?? shared.share_token,
        // Only a pending tombstone is pushed; the delete must still reach the cloud.
        kept.deleted_at ? "pending" : kept.sync_status,
        kept.id
      );
      return removed;
    });

    for (const cloudId of cloudIds) {
      try {
        const copies = readCopies.all(cloudId);
        // A row with no account joins the one account holding the note, as a
        // pull adopts it. With two accounts each keeps its own and it stays out.
        const accounts = [...new Set(copies.map((note) => note.account_id).filter(Boolean))];
        const groups =
          accounts.length > 1
            ? accounts.map((account) => copies.filter((note) => note.account_id === account))
            : [copies];
        for (const group of groups) {
          const held = group.some(
            (note) =>
              note.folder_delete_pending || note.cloud_create_pending || note.cloud_create_rejected
          );
          if (group.length > 1 && !held) {
            const account = group.find((note) => note.account_id)?.account_id ?? null;
            // Only after the merge committed: a rolled-back one removed nothing.
            const removed = merge(group, account);
            removedIds.push(...removed.map((note) => note.id));
            removedNotes.push(...removed);
          }
        }
      } catch (error) {
        debugLogger.error("Merging note copies failed", { error: error.message }, "database");
      }
    }
    return removedIds;
  }

  // newKeyIfTaken: a cloud row whose
  // client key another account's note, or a note bound to another cloud row,
  // holds here is stored under a key of its own instead of being skipped.
  upsertNoteFromCloud(
    cloudNote,
    localFolderId,
    localSpaceId = null,
    { newKeyIfTaken = false } = {}
  ) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const requestedFolderId = localFolderId;
      // A cloud row with no space is a personal note: the default's Private.
      let spaceId = localSpaceId ?? this.getDefaultPrivateSpaceId();
      const existing =
        (cloudNote.client_note_id &&
          this.db
            .prepare("SELECT * FROM notes WHERE client_note_id = ?")
            .get(cloudNote.client_note_id)) ||
        this._getNoteByCloudId(cloudNote.id);
      if (
        cloudNote.private_workspace_id == null &&
        this._keepsPrivatePlacement(existing?.space_id, spaceId)
      ) {
        spaceId = existing.space_id;
        const folderSpaceId =
          localFolderId == null
            ? null
            : this.db.prepare("SELECT space_id FROM folders WHERE id = ?").get(localFolderId)
                ?.space_id;
        // Only a folder in its own Private section can take it. Otherwise, the
        // cloud's root included, it stays filed where it is.
        if (folderSpaceId !== spaceId) localFolderId = existing.folder_id;
      }
      const accountId = this._accountIdForSpace(spaceId);
      // Rows without an account (created signed out or before attribution) and
      // personal<->team moves are adopted as before; only another account's
      // row or another cloud row is left alone. Never throw: one bad row would
      // abort the whole pull and stall its cursor.
      const otherAccount = existing?.account_id && accountId && existing.account_id !== accountId;
      const otherCloudRow = existing?.cloud_id && existing.cloud_id !== cloudNote.id;
      if ((otherAccount || otherCloudRow) && newKeyIfTaken) {
        // The row holding the key is left as it is. This account's own copy of
        // the cloud row keeps its key; otherwise the note gets a new one.
        const own = this._getNoteByCloudId(cloudNote.id);
        return this.upsertNoteFromCloud(
          { ...cloudNote, client_note_id: own?.client_note_id ?? randomUUID() },
          requestedFolderId,
          localSpaceId
        );
      }
      if (otherAccount || otherCloudRow) {
        debugLogger.warn(
          "Skipping cloud note that belongs to another local row",
          { otherAccount: Boolean(otherAccount), otherCloudRow: Boolean(otherCloudRow) },
          "database"
        );
        // IPC broadcasts every returned note, so a skipped row must stay private.
        return null;
      }
      const versioned = hasNoteRevision(cloudNote.revision);
      // A copy older than the revision this device acknowledged is stale. One
      // without a revision (an API that predates them) applies as before and
      // drops the local revision.
      if (
        versioned &&
        hasNoteRevision(existing?.cloud_revision) &&
        cloudNote.revision < existing.cloud_revision
      )
        return existing;
      // A copy with no folder says nothing about a note whose link hasn't gone
      // up yet: its folder has no cloud id, or the link is queued to push.
      const keepsLocalFolder =
        !cloudNote.folder_id &&
        existing?.folder_id != null &&
        existing.space_id === spaceId &&
        (existing.sync_status === FOLDER_LINK_PENDING ||
          this.db.prepare("SELECT cloud_id FROM folders WHERE id = ?").get(existing.folder_id)
            ?.cloud_id == null);
      const syncStatus =
        keepsLocalFolder && existing.sync_status === FOLDER_LINK_PENDING
          ? FOLDER_LINK_PENDING
          : "synced";
      const cleared = versioned ? clearedNoteFields(cloudNote) : [];
      const clearsContent = cleared.includes("content");
      const clearsSummary = cleared.includes("enhanced_content");
      cloudNote = { ...cloudNote };
      // Until the cloud row has a client id the local copy keeps its own, and a
      // new copy needs one: a row without a key can't be matched or conflict-gated.
      if (!cloudNote.client_note_id) {
        cloudNote.client_note_id = existing?.client_note_id ?? randomUUID();
      }
      // A note created through the public API without a title has none in the
      // cloud; the local column requires one.
      if (cloudNote.title == null) cloudNote.title = "Untitled Note";
      if (!cloudNote.content?.trim()) cloudNote.content = "";
      if (!cloudNote.enhanced_content?.trim()) cloudNote.enhanced_content = null;
      if (clearsSummary) {
        for (const key of SUMMARY_CLEARED_METADATA) cloudNote[key] = null;
      }
      const hasExplicitCreator = Object.prototype.hasOwnProperty.call(
        cloudNote,
        "created_by_user_id"
      );
      const hasLegacyCreator = Object.prototype.hasOwnProperty.call(cloudNote, "user_id");
      const createdByUserId = hasExplicitCreator ? cloudNote.created_by_user_id : cloudNote.user_id;
      const creatorUpdate =
        hasExplicitCreator || hasLegacyCreator
          ? "excluded.created_by_user_id"
          : "created_by_user_id";
      const hasExplicitUpdater = Object.prototype.hasOwnProperty.call(
        cloudNote,
        "updated_by_user_id"
      );
      const updaterUpdate = hasExplicitUpdater
        ? "excluded.updated_by_user_id"
        : "updated_by_user_id";
      // Sync must never replace non-empty local content/enhanced_content/
      // transcript with an empty cloud value (#1290, the #938 invariant),
      // unless the cloud recorded that empty value as a deliberate clear.
      // The enhancement prompt/hash/template travel with enhanced_content.
      const keepsLocalContent = clearsContent
        ? "0"
        : "COALESCE(excluded.content, '') = '' AND COALESCE(content, '') <> ''";
      const keepsLocalSummary = clearsSummary
        ? "0"
        : "COALESCE(excluded.enhanced_content, '') = '' AND COALESCE(enhanced_content, '') <> ''";
      // An API that predates template ids omits the key; keep the local one.
      const templateIdUpdate = Object.prototype.hasOwnProperty.call(
        cloudNote,
        "enhancement_template_id"
      )
        ? `CASE WHEN ${keepsLocalSummary}
            THEN enhancement_template_id ELSE excluded.enhancement_template_id END`
        : "enhancement_template_id";
      const stmt = this.db.prepare(`
        INSERT INTO notes (client_note_id, cloud_id, title, content, enhanced_content,
          enhancement_prompt, enhancement_template_id, enhanced_at_content_hash, note_type, source_file,
          audio_duration_seconds, transcript, folder_id, space_id, participants, people_present, calendar_event_id,
          diarization_enabled, expected_speaker_count, updated_by_user_id, owner_user_id, created_by_user_id, sync_status, created_at, updated_at,
          cloud_updated_at, account_id, cloud_revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?, ?, ?, ?)
        ON CONFLICT(client_note_id) DO UPDATE SET
          cloud_id = excluded.cloud_id,
          title = excluded.title,
          content = CASE WHEN ${keepsLocalContent}
            THEN content ELSE excluded.content END,
          enhanced_content = CASE WHEN ${keepsLocalSummary}
            THEN enhanced_content ELSE excluded.enhanced_content END,
          enhancement_prompt = CASE WHEN ${keepsLocalSummary}
            THEN enhancement_prompt ELSE excluded.enhancement_prompt END,
          enhancement_template_id = ${templateIdUpdate},
          enhanced_at_content_hash = CASE WHEN ${keepsLocalSummary}
            THEN enhanced_at_content_hash ELSE excluded.enhanced_at_content_hash END,
          transcript = CASE
            WHEN COALESCE(excluded.transcript, '') = '' AND COALESCE(transcript, '') <> ''
            THEN transcript ELSE excluded.transcript END,
          folder_id = excluded.folder_id,
          space_id = excluded.space_id,
          account_id = excluded.account_id,
          participants = COALESCE(excluded.participants, participants),
          people_present = COALESCE(excluded.people_present, people_present),
          calendar_event_id = COALESCE(excluded.calendar_event_id, calendar_event_id),
          diarization_enabled = COALESCE(excluded.diarization_enabled, diarization_enabled),
          expected_speaker_count = COALESCE(excluded.expected_speaker_count, expected_speaker_count),
          updated_by_user_id = ${updaterUpdate},
          owner_user_id = COALESCE(excluded.owner_user_id, owner_user_id),
          created_by_user_id = ${creatorUpdate},
          -- A delete made while this pull was in flight must still reach the cloud.
          sync_status = CASE WHEN deleted_at IS NOT NULL THEN sync_status ELSE '${syncStatus}' END,
          left_team = 0,
          updated_at = excluded.updated_at,
          cloud_updated_at = excluded.cloud_updated_at,
          cloud_revision = excluded.cloud_revision,
          cloud_create_rejected = 0,
          cloud_create_pending = NULL,
          content_sync_operation = NULL,
          enhanced_content_sync_operation = NULL
      `);
      // The cloud row's client id wins, so the next pull matches by key.
      if (existing && existing.client_note_id !== cloudNote.client_note_id) {
        if (this._protectSyncIdentity("note", existing.id)) return existing;
        this.db
          .prepare("UPDATE notes SET client_note_id = ? WHERE id = ?")
          .run(cloudNote.client_note_id, existing.id);
      }
      stmt.run(
        cloudNote.client_note_id,
        cloudNote.id,
        cloudNote.title,
        cloudNote.content,
        cloudNote.enhanced_content || null,
        cloudNote.enhancement_prompt || null,
        cloudNote.enhancement_template_id || null,
        cloudNote.enhanced_at_content_hash || null,
        cloudNote.note_type || "personal",
        cloudNote.source_file || null,
        cloudNote.audio_duration_seconds || null,
        cloudNote.transcript || null,
        keepsLocalFolder ? existing.folder_id : localFolderId,
        spaceId,
        cloudNote.participants || null,
        peoplePresentColumn(cloudNote.people_present),
        // "" is the cloud's record of a deliberate unlink; NULL means the API
        // omitted the field, which the COALESCE above treats as "keep local".
        cloudNote.calendar_event_id ?? null,
        cloudNote.diarization_enabled ?? null,
        normalizeStoredSpeakerCount(cloudNote.expected_speaker_count),
        cloudNote.updated_by_user_id || null,
        cloudNote.user_id ?? null,
        createdByUserId ?? null,
        cloudNote.created_at,
        cloudNote.updated_at,
        cloudNote.updated_at,
        accountId,
        versioned ? cloudNote.revision : null
      );
      const note = this.db
        .prepare("SELECT * FROM notes WHERE client_note_id = ?")
        .get(cloudNote.client_note_id);
      this._notifyChangedMeetingInvite(existing, note);
      return note;
    } catch (error) {
      debugLogger.error("Error upserting note from cloud", { error: error.message }, "database");
      throw error;
    }
  }

  _leftTeamDuringPush(snapshotSpaceId, currentSpaceId) {
    const kindOf = this.db.prepare("SELECT kind FROM spaces WHERE id = ?");
    return kindOf.get(snapshotSpaceId)?.kind === "team" &&
      kindOf.get(currentSpaceId)?.kind === "private"
      ? 1
      : 0;
  }

  // Runs once, when the sync operation columns are added. Unsynced text from
  // a build without them is the user's own edit, so it is marked as a set.
  // A blank stays unmarked, since a released
  // build's blank is no deliberate clear. A database that predates sync
  // status has never synced any of its notes.
  _markUnsyncedNoteTextAsSet() {
    const hasSyncStatus = this.db
      .prepare("PRAGMA table_info(notes)")
      .all()
      .some((column) => column.name === "sync_status");
    const rows = this.db
      .prepare(
        `SELECT id, content, enhanced_content FROM notes
         ${hasSyncStatus ? "WHERE sync_status IS NOT 'synced'" : ""}`
      )
      .all();
    const mark = this.db.prepare(
      `UPDATE notes SET content_sync_operation = ?, enhanced_content_sync_operation = ?
       WHERE id = ?`
    );
    this.db.transaction(() => {
      for (const row of rows) {
        const content = typedTextOperation(row.content);
        const summary = typedTextOperation(row.enhanced_content);
        if (content || summary) mark.run(content, summary, row.id);
      }
    })();
  }

  // Runs once, when the create attempt columns are added. Earlier versions
  // only marked a deleted note or chat as deleted, so one that never synced
  // stayed on the device. This removes those rows with their speaker rows and
  // messages. Rows a pending folder delete holds stay, so a refused folder
  // delete can still restore them, and so do live chats about a removed note.
  _removeNeverSyncedTombstones() {
    const neverSynced = `deleted_at IS NOT NULL AND cloud_id IS NULL AND cloud_create_attempted = 0
      AND id NOT IN (SELECT entity_id FROM optimistic_folder_delete_rows WHERE entity_type = ?)`;
    const notes = `SELECT id FROM notes WHERE ${neverSynced}`;
    this.db.transaction(() => {
      this._deleteSpeakerRowsForNotes(notes, "note");
      this.db.prepare(`DELETE FROM notes WHERE id IN (${notes})`).run("note");
      this._hardDeleteConversationsWhere(neverSynced, ["conversation"]);
    })();
  }

  keepTranscriptOnDeletedNote(id, transcript) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (typeof transcript !== "string") return { success: false, error: "Invalid transcript" };
      const accountScope = this._accountScopeCondition("notes");
      const result = this.db
        .prepare(
          `UPDATE notes
           SET transcript = ?, restore_pending = 1,
               updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
           WHERE id = ? AND deleted_at IS NOT NULL AND cloud_id IS NOT NULL
             AND sync_status = 'pending' AND ${accountScope.sql}
             AND NOT EXISTS (
               SELECT 1 FROM optimistic_folder_delete_rows r
               WHERE r.entity_type = 'note' AND r.entity_id = notes.id
             )`
        )
        .run(transcript, id, ...accountScope.params);
      if (result.changes > 0) return { success: true, id };
      // Revived meanwhile (its delete was denied): an ordinary save takes it.
      const live = this.getNote(id);
      return live && !live.deleted_at
        ? { success: false, id, code: "note_live" }
        : { success: false, id, error: "Note not found" };
    } catch (error) {
      debugLogger.error(
        "Error keeping a deleted note's transcript",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  _hardDeleteNote(id, { expected } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(id)) return { success: false, id, error: "Note not found" };
      const result = this.db.transaction(() => {
        if (expected) {
          const current = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
          if (!rowMatchesSnapshot(current, expected, NOTE_PULLED_DELETE_FIELDS)) {
            return { changed: true };
          }
        }
        this._retireConversationsWhere("note_id = ?", [id], {
          scrubSyncedMessages: true,
        });
        this._deleteSpeakerRowsForNotes("SELECT id FROM notes WHERE id = ?", id);
        return this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
      })();
      if (result.changed) return { success: false, id, code: "note_changed" };
      return { success: result.changes > 0, id };
    } catch (error) {
      debugLogger.error("Error hard deleting note", { error: error.message }, "database");
      throw error;
    }
  }

  // A folder DELETE permission denial means the server changed nothing.
  // Restore only rows hidden by that exact optimistic operation; independent
  // note/conversation tombstones were never journaled and remain deleted.
  restoreFolderAfterDeniedDelete(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._getFolderInAccountScope(id, { pendingDelete: true })) {
        return { success: false, id, error: "Folder not found" };
      }
      return this.db.transaction(() => {
        const heldFolders = [id, ...this._heldUnsyncedSubfolders(id).map((row) => row.id)].map(
          (heldId) => this._heldFolderRestoreState(heldId, heldId !== id)
        );
        const refused = heldFolders.find((held) => !held.success);
        if (refused) return { ...refused, id };

        const restoreFolder = this.db.prepare(
          `UPDATE folders
           SET deleted_at = ?, sync_status = ?, updated_at = ?, name = ?
           WHERE id = ?`
        );
        const restoreNote = this.db.prepare(
          `UPDATE notes
           SET deleted_at = ?, sync_status = ?, updated_at = ?
           WHERE id = ?`
        );
        const restoreConversation = this.db.prepare(
          `UPDATE agent_conversations
           SET deleted_at = ?, sync_status = ?, updated_at = ?
           WHERE id = ?`
        );
        const restoreRow = (statement, state, rowId) =>
          statement.run(
            state.original_deleted_at,
            state.original_sync_status,
            state.original_updated_at,
            rowId
          );
        const clearJournal = this.db.prepare(
          "DELETE FROM optimistic_folder_delete_rows WHERE folder_id = ?"
        );
        for (const held of heldFolders) {
          const { folder, folderId, name, folderState, noteStates, conversationStates } = held;
          restoreFolder.run(
            folderState.original_deleted_at,
            folderState.original_sync_status,
            folderState.original_updated_at,
            name,
            folderId
          );
          for (const state of noteStates) restoreRow(restoreNote, state, state.entity_id);
          for (const state of conversationStates) {
            restoreRow(restoreConversation, state, state.entity_id);
          }

          // A stand-in folder comes back for the signed-out notes it holds. The
          // account's own rows in it go to its folder of that name at home, as
          // the per-account split files them, or it could no longer see them.
          if (folder.account_id == null && !this._getFolderInAccountScope(folderId)) {
            const home = this.getDefaultPrivateSpaceId();
            const target =
              this._privateFolderNamed(home, this.activeAccountId, name) ??
              Number(
                this.db
                  .prepare(
                    "INSERT INTO folders (name, is_default, sort_order, client_folder_id, sync_status, space_id, account_id) VALUES (?, ?, ?, ?, 'synced', ?, ?)"
                  )
                  .run(
                    name,
                    folder.is_default,
                    folder.sort_order,
                    randomUUID(),
                    home,
                    this.activeAccountId
                  ).lastInsertRowid
              );
            for (const table of ["notes", "agent_conversations"]) {
              this.db
                .prepare(
                  `UPDATE ${table} SET space_id = ?, folder_id = ? WHERE folder_id = ? AND account_id = ?`
                )
                .run(home, target, folderId, this.activeAccountId);
            }
          }

          clearJournal.run(folderId);
        }
        const getFolder = this.db.prepare("SELECT * FROM folders WHERE id = ?");
        const getNote = this.db.prepare("SELECT * FROM notes WHERE id = ?");
        return {
          success: true,
          id,
          folder: getFolder.get(id),
          subfolders: heldFolders.slice(1).map(({ folderId }) => getFolder.get(folderId)),
          notes: heldFolders.flatMap(({ noteStates }) =>
            noteStates.map((state) => getNote.get(state.entity_id))
          ),
          conversationIds: heldFolders.flatMap(({ conversationStates }) =>
            conversationStates.map((state) => state.entity_id)
          ),
        };
      })();
    } catch (error) {
      debugLogger.error(
        "Error restoring folder after denied delete",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  _isFolderDeleteHeld(id) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM optimistic_folder_delete_rows WHERE folder_id = ? AND entity_type = 'folder'"
      )
      .get(id);
  }

  // Subfolders with no cloud id that a parent's pending DELETE hides. They have
  // no DELETE of their own, so they settle with the parent.
  _heldUnsyncedSubfolders(parentId) {
    return this.db
      .prepare(
        `SELECT f.* FROM folders f
         WHERE f.parent_folder_id = ? AND f.cloud_id IS NULL AND EXISTS (
           SELECT 1 FROM optimistic_folder_delete_rows r
           WHERE r.folder_id = f.id AND r.entity_type = 'folder'
         )`
      )
      .all(parentId);
  }

  // Reads and checks one held folder's journal without writing. A merge or
  // claim moves a held folder with its own name, so a Private can hold a live
  // namesake: there the folder comes back renamed, which nothing syncs. A
  // teamspace folder's name is the team's, and a local rename would fight the
  // server's, so that clash waits for the user. A subfolder the server never saw
  // takes a free name rather than refuse, since refusing would keep its parent
  // and all their notes hidden until the user renamed a folder.
  _heldFolderRestoreState(id, renameOnClash) {
    const journalRows = this.db
      .prepare(
        `SELECT * FROM optimistic_folder_delete_rows
         WHERE folder_id = ?
         ORDER BY CASE entity_type
           WHEN 'folder' THEN 0 WHEN 'note' THEN 1 ELSE 2 END, entity_id`
      )
      .all(id);
    const folderState = journalRows.find((row) => row.entity_type === "folder");
    if (!folderState) {
      return { success: false, error: "Folder delete rollback not found" };
    }

    const folder = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
    if (!folder) {
      return { success: false, error: "Folder row is missing" };
    }
    const collision = this.db
      .prepare(
        "SELECT id FROM folders WHERE name = ? AND space_id = ? AND deleted_at IS NULL AND id != ?"
      )
      .get(folder.name, folder.space_id, id);
    let name = folder.name;
    if (collision) {
      const kind = this.db
        .prepare("SELECT kind FROM spaces WHERE id = ?")
        .get(folder.space_id)?.kind;
      if (kind !== "private" && !renameOnClash) {
        return {
          success: false,
          reason: "name-taken",
          error: "Folder name is no longer available",
        };
      }
      name = this._uniqueFolderName(folder.space_id, folder.account_id, folder.name, id);
    }

    const noteStates = journalRows.filter((row) => row.entity_type === "note");
    const conversationStates = journalRows.filter((row) => row.entity_type === "conversation");
    const noteExists = this.db.prepare("SELECT 1 FROM notes WHERE id = ?");
    const conversationExists = this.db.prepare("SELECT 1 FROM agent_conversations WHERE id = ?");
    if (noteStates.some((row) => !noteExists.get(row.entity_id))) {
      return { success: false, error: "A folder note row is missing" };
    }
    if (conversationStates.some((row) => !conversationExists.get(row.entity_id))) {
      return { success: false, error: "A folder conversation row is missing" };
    }
    return {
      success: true,
      folder,
      folderId: id,
      name,
      folderState,
      noteStates,
      conversationStates,
    };
  }

  // Forks notes to the private space root with fresh identities, so the next
  // push creates them as personal rows and the server row (if any) stays where
  // it is. A note's chat follows it: any container scope is cleared so container
  // cleanup can't retire a conversation whose note survived.
  _forkNotesToPrivateSpace(noteIds, privateSpaceId, folderId = null) {
    if (noteIds.length === 0) return [];
    const accountId = this._accountIdForSpace(privateSpaceId);
    const fork = this.db.prepare(
      "UPDATE notes SET space_id = ?, folder_id = ?, account_id = ?, client_note_id = ?, cloud_id = NULL, cloud_updated_at = NULL, cloud_revision = NULL, cloud_create_rejected = 0, cloud_create_pending = NULL, cloud_create_attempted = 0, owner_user_id = NULL, updated_by_user_id = NULL, sync_status = 'pending', left_team = 0, is_shared = 0, share_token = NULL, updated_at = datetime('now') WHERE id = ?"
    );
    const detachConversation = this.db.prepare(
      "UPDATE agent_conversations SET space_id = NULL, folder_id = NULL WHERE note_id = ?"
    );
    const getNote = this.db.prepare("SELECT * FROM notes WHERE id = ?");
    return noteIds.map((noteId) => {
      const clientId = this._protectSyncIdentity("note", noteId)
        ? getNote.get(noteId).client_note_id
        : randomUUID();
      fork.run(privateSpaceId, folderId, accountId, clientId, noteId);
      detachConversation.run(noteId);
      return getNote.get(noteId);
    });
  }

  // The server never saw this folder, so no folder DELETE can reach its notes.
  // One the server holds or may hold (a create was attempted) would come back
  // without its own delete, so it stays as a pending tombstone, out of the
  // folder so it outlives the row. Mirrors deleteNote.
  _tombstoneSentNotesOfUnsyncedFolder(folderId) {
    const noteIds = this.db
      .prepare(
        `SELECT id FROM notes
         WHERE (folder_id = ? OR id IN (
             SELECT entity_id FROM optimistic_folder_delete_rows
             WHERE folder_id = ? AND entity_type = 'note'
           ))
           AND (cloud_id IS NOT NULL OR cloud_create_attempted = 1)`
      )
      .all(folderId, folderId)
      .map((row) => row.id);
    if (noteIds.length === 0) return;
    const placeholders = noteIds.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE notes
         SET folder_id = NULL, deleted_at = COALESCE(deleted_at, datetime('now')),
             sync_status = 'pending',
             updated_at = CASE WHEN deleted_at IS NULL THEN datetime('now') ELSE updated_at END
         WHERE id IN (${placeholders})`
      )
      .run(...noteIds);
    this.db
      .prepare(
        `DELETE FROM optimistic_folder_delete_rows
         WHERE folder_id = ? AND entity_type = 'note' AND entity_id IN (${placeholders})`
      )
      .run(folderId, ...noteIds);
  }

  upsertFolderFromCloud(cloudFolder, localSpaceId = null, { newKeyIfTaken = false } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // A cloud row with no space is a personal folder: the default's Private.
      let spaceId = localSpaceId ?? this.getDefaultPrivateSpaceId();
      const current = this.db
        .prepare(
          `SELECT f.id, f.space_id, f.account_id, s.kind AS space_kind FROM folders f
           LEFT JOIN spaces s ON s.id = f.space_id WHERE f.client_folder_id = ?`
        )
        .get(cloudFolder.client_folder_id);
      const accountScope = this._accountScopeCondition("folders");
      const ownCopy = () =>
        this.db
          .prepare(
            `SELECT client_folder_id FROM folders WHERE cloud_id = ? AND ${accountScope.sql}
             ORDER BY deleted_at IS NOT NULL, id LIMIT 1`
          )
          .get(cloudFolder.id, ...accountScope.params);
      const hiddenPrivateHolder =
        current != null &&
        current.account_id == null &&
        current.space_kind === "private" &&
        this.activeAccountId != null &&
        !this.db
          .prepare(`SELECT 1 FROM folders WHERE id = ? AND ${accountScope.sql}`)
          .get(current.id, ...accountScope.params);
      const own = hiddenPrivateHolder ? ownCopy() : undefined;
      const keepsHolder =
        hiddenPrivateHolder &&
        (own != null ||
          Boolean(
            this.db
              .prepare(
                `SELECT 1 FROM notes WHERE folder_id = ?
                 UNION ALL SELECT 1 FROM agent_conversations WHERE folder_id = ? LIMIT 1`
              )
              .get(current.id, current.id)
          ));
      if (
        cloudFolder.private_workspace_id == null &&
        !keepsHolder &&
        this._keepsPrivatePlacement(current?.space_id, spaceId)
      )
        spaceId = current.space_id;
      const accountId = this._accountIdForSpace(spaceId);
      if (
        keepsHolder ||
        (newKeyIfTaken && current?.account_id && accountId && current.account_id !== accountId)
      ) {
        // That folder is left as it is. This account's own copy of the cloud
        // folder keeps its key; otherwise the folder gets a new one.
        const copy = keepsHolder ? own : ownCopy();
        return this.upsertFolderFromCloud(
          { ...cloudFolder, client_folder_id: copy?.client_folder_id ?? randomUUID() },
          localSpaceId
        );
      }
      const updatedAt = cloudFolder.updated_at || cloudFolder.created_at;
      const previous = this.db
        .prepare("SELECT id, cloud_id FROM folders WHERE client_folder_id = ?")
        .get(cloudFolder.client_folder_id);
      const carriedParentId = previous
        ? this._cloudParentInSpace(cloudFolder, previous.id, spaceId)
        : null;
      // A parent never sits in another space, so a space change keeps the
      // server's parent only when that parent is here too (a Private→Private
      // move carries subfolders with their parent).
      const stmt = this.db.prepare(`
        INSERT INTO folders (client_folder_id, cloud_id, name, is_default, sort_order, space_id, account_id, sync_status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?)
        ON CONFLICT(client_folder_id) DO UPDATE SET
          cloud_id = excluded.cloud_id,
          name = excluded.name,
          sort_order = excluded.sort_order,
          space_id = excluded.space_id,
          parent_folder_id = CASE WHEN space_id = excluded.space_id THEN parent_folder_id
            ELSE ${carriedParentId == null ? "NULL" : Number(carriedParentId)} END,
          account_id = excluded.account_id,
          sync_status = 'synced',
          left_team = 0,
          updated_at = excluded.updated_at
      `);
      try {
        stmt.run(
          cloudFolder.client_folder_id,
          cloudFolder.id,
          cloudFolder.name,
          cloudFolder.is_default ? 1 : 0,
          cloudFolder.sort_order || 0,
          spaceId,
          accountId,
          cloudFolder.created_at,
          updatedAt
        );
        if (previous && !previous.cloud_id) this._queueFolderLinkPushes(previous.id);
      } catch (err) {
        // A live same-named folder of the same owner already exists in this
        // space (the partial unique name indexes are a different conflict
        // target than the client_folder_id upsert). Converge on the existing
        // folder by adopting the cloud row's identity instead of wedging the
        // pull.
        // Match the error code, not the message text (which SQLite could
        // reformat); the column check keeps client_folder_id collisions on
        // the rethrow path.
        if (err.code !== "SQLITE_CONSTRAINT_UNIQUE" || !err.message.includes("folders.space_id")) {
          throw err;
        }
        const existing = this.db
          .prepare(
            "SELECT id, cloud_id, parent_folder_id FROM folders WHERE space_id = ? AND name = ? AND account_id IS ? AND deleted_at IS NULL"
          )
          .get(spaceId, cloudFolder.name, accountId);
        if (!existing) throw err;
        // A Private folder with a default's name is top-level here, wherever the
        // server keeps it, so it joins the local namesake (an unsent default)
        // rather than leave that default a create the server refuses for good.
        if (
          (existing.cloud_id && existing.cloud_id !== cloudFolder.id) ||
          (!this._isReservedSubfolderName(spaceId, cloudFolder.name) &&
            this._folderAtOtherLevel(existing, cloudFolder))
        ) {
          // The namesake is another cloud folder (one backed up before
          // placement beside a placed one, or a rename that hasn't synced), or
          // sits under another parent, where the server keeps a same-named
          // folder apart too: taking its identity would move its notes. This
          // one keeps a name of its own here instead.
          const holder = this.db
            .prepare("SELECT id FROM folders WHERE client_folder_id = ?")
            .get(cloudFolder.client_folder_id);
          stmt.run(
            cloudFolder.client_folder_id,
            cloudFolder.id,
            this._uniqueFolderName(spaceId, accountId, cloudFolder.name, holder?.id ?? null),
            cloudFolder.is_default ? 1 : 0,
            cloudFolder.sort_order || 0,
            spaceId,
            accountId,
            cloudFolder.created_at,
            updatedAt
          );
          if (previous && !previous.cloud_id) this._queueFolderLinkPushes(previous.id);
        } else {
          if (this._protectSyncIdentity("folder", existing.id)) return null;
          const holder = this.db
            .prepare("SELECT id FROM folders WHERE client_folder_id = ? AND id != ?")
            .get(cloudFolder.client_folder_id, existing.id);
          if (holder && this._protectSyncIdentity("folder", holder.id)) return null;
          this.db.transaction(() => {
            // A different local row already tracked this cloud folder (rename
            // collision via the DO UPDATE branch) — fork it so the winner can
            // take the cloud identity without violating the client id index.
            if (holder) this.forkFolderIdentity(holder.id);
            this.db
              .prepare(
                "UPDATE folders SET client_folder_id = ?, cloud_id = ?, sort_order = ?, sync_status = 'synced', left_team = 0, updated_at = ? WHERE id = ?"
              )
              .run(
                cloudFolder.client_folder_id,
                cloudFolder.id,
                cloudFolder.sort_order || 0,
                updatedAt,
                existing.id
              );
            if (!existing.cloud_id) this._queueFolderLinkPushes(existing.id);
          })();
        }
      }
      const folder = this.db
        .prepare("SELECT * FROM folders WHERE client_folder_id = ?")
        .get(cloudFolder.client_folder_id);
      if (folder?.account_id) this._claimFolderNotes(folder.id, folder.account_id);
      // A move made on another device arrives as a new space_id; the folder's
      // chats follow it, as they do in moveFolderToSpace.
      if (folder) {
        this.db
          .prepare(
            "UPDATE agent_conversations SET space_id = ? WHERE folder_id = ? AND space_id IS NOT ?"
          )
          .run(folder.space_id, folder.id, folder.space_id);
      }
      return folder;
    } catch (error) {
      debugLogger.error("Error upserting folder from cloud", { error: error.message }, "database");
      throw error;
    }
  }

  // Whether a local folder sits under another parent than the cloud row names.
  // A row from an API without parents says nothing.
  _folderAtOtherLevel(local, cloudFolder) {
    if (cloudFolder.parent_folder_id === undefined) return false;
    const localParent =
      local.parent_folder_id == null
        ? null
        : (this.db.prepare("SELECT cloud_id FROM folders WHERE id = ?").get(local.parent_folder_id)
            ?.cloud_id ?? `local:${local.parent_folder_id}`);
    return localParent !== (cloudFolder.parent_folder_id ?? null);
  }

  // The local folder a pulled folder's server parent is, when it can hold
  // folderId in spaceId: a live top-level folder there other than folderId,
  // which itself is no default, has no default's name in Private, and holds no
  // subfolders.
  _cloudParentInSpace(cloudFolder, folderId, spaceId) {
    if (
      !cloudFolder.parent_folder_id ||
      cloudFolder.is_default ||
      this._isReservedSubfolderName(spaceId, cloudFolder.name)
    ) {
      return null;
    }
    const accountScope = this._accountScopeCondition("folders");
    const parent = this.db
      .prepare(
        `SELECT id FROM folders
         WHERE cloud_id = ? AND space_id = ? AND id != ? AND parent_folder_id IS NULL
           AND deleted_at IS NULL AND ${accountScope.sql}
         ORDER BY id LIMIT 1`
      )
      .get(cloudFolder.parent_folder_id, spaceId, folderId, ...accountScope.params);
    if (!parent) return null;
    const hasSubfolders = this.db
      .prepare("SELECT 1 FROM folders WHERE parent_folder_id = ? AND deleted_at IS NULL LIMIT 1")
      .get(folderId);
    return hasSubfolders ? null : parent.id;
  }

  acknowledgeFolderCreate(
    id,
    snapshot,
    expectedCloudId,
    responseClientFolderId,
    cloudId,
    cloudUpdatedAt = null
  ) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._getFolderInAccountScope(id)) {
        return { success: true, outcome: "identity-changed", changes: 0 };
      }
      if (
        !snapshot?.client_folder_id ||
        (expectedCloudId !== null && typeof expectedCloudId !== "string") ||
        !responseClientFolderId ||
        !cloudId
      ) {
        return { success: false, outcome: "unresolved", changes: 0 };
      }

      return this.db.transaction(() => {
        const current = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
        if (
          !current ||
          current.client_folder_id !== snapshot.client_folder_id ||
          current.cloud_id !== expectedCloudId
        ) {
          return { success: true, outcome: "identity-changed", changes: 0 };
        }
        if (expectedCloudId !== null && expectedCloudId !== cloudId) {
          return { success: true, outcome: "unresolved", changes: 0 };
        }
        const responseIdentityHolder = this.db
          .prepare("SELECT id FROM folders WHERE client_folder_id = ? AND id != ?")
          .get(responseClientFolderId, id);
        if (
          responseIdentityHolder ||
          (current.client_folder_id !== responseClientFolderId &&
            this._protectSyncIdentity("folder", id))
        ) {
          return { success: true, outcome: "unresolved", changes: 0 };
        }

        const unchanged = rowMatchesSnapshot(current, snapshot, FOLDER_ACK_FIELDS);
        const leftTeam = this._leftTeamDuringPush(snapshot.space_id, current.space_id);
        if (expectedCloudId === null) this._queueFolderLinkPushes(id);

        if (unchanged) {
          const result = this.db
            .prepare(
              `UPDATE folders
               SET client_folder_id = ?, cloud_id = ?, sync_status = 'synced',
                   left_team = 0, updated_at = COALESCE(?, updated_at)
               WHERE id = ? AND client_folder_id = ? AND cloud_id IS ?`
            )
            .run(
              responseClientFolderId,
              cloudId,
              cloudUpdatedAt,
              id,
              snapshot.client_folder_id,
              expectedCloudId
            );
          this._claimLegacyPrivateRow("folders", id);
          return { success: true, outcome: "synced", changes: result.changes };
        }

        const result = this.db
          .prepare(
            `UPDATE folders
             SET client_folder_id = ?, cloud_id = ?, sync_status = 'pending',
                 left_team = CASE WHEN ? = 1 THEN 1 ELSE left_team END
             WHERE id = ? AND client_folder_id = ? AND cloud_id IS ?`
          )
          .run(
            responseClientFolderId,
            cloudId,
            leftTeam,
            id,
            snapshot.client_folder_id,
            expectedCloudId
          );
        this._claimLegacyPrivateRow("folders", id);
        return { success: true, outcome: "pending", changes: result.changes };
      })();
    } catch (error) {
      debugLogger.error("Error acknowledging folder create", { error: error.message }, "database");
      throw error;
    }
  }

  // A note with a cloud id in a folder that just got its first one went up with
  // no folder, so the server needs the link. updated_at stays: nothing was edited.
  // A row with no server base is left unfiled: its PATCH would be last-write-wins,
  // and it carries the whole note over whatever the cloud holds now.
  _queueFolderLinkPushes(folderId) {
    const accountScope = this._accountScopeCondition("notes");
    this.db
      .prepare(
        `UPDATE notes SET sync_status = ?
         WHERE folder_id = ? AND deleted_at IS NULL AND sync_status = 'synced'
           AND cloud_id IS NOT NULL
           AND (cloud_revision IS NOT NULL OR cloud_updated_at IS NOT NULL)
           AND ${accountScope.sql}`
      )
      .run(FOLDER_LINK_PENDING, folderId, ...accountScope.params);
  }

  forkFolderIdentity(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._getFolderInAccountScope(id) || this._protectSyncIdentity("folder", id))
        return { success: false };
      const result = this.db
        .prepare(
          "UPDATE folders SET client_folder_id = ?, cloud_id = NULL, sync_status = 'pending', left_team = 0 WHERE id = ?"
        )
        .run(randomUUID(), id);
      return { success: result.changes > 0 };
    } catch (error) {
      debugLogger.error("Error forking folder identity", { error: error.message }, "database");
      throw error;
    }
  }

  // Main validates ownership and note kind; renderer-supplied names never decide privacy.
  protectConversation(id, notes, deviceOnly, expectedAccountId) {
    try {
      if (
        !Number.isSafeInteger(id) ||
        id <= 0 ||
        !Array.isArray(notes) ||
        typeof deviceOnly !== "boolean" ||
        !(expectedAccountId === null || typeof expectedAccountId === "string") ||
        notes.some(
          (reference) =>
            !reference ||
            !Number.isSafeInteger(reference.id) ||
            reference.id <= 0 ||
            !Number.isSafeInteger(reference.space_id) ||
            reference.space_id <= 0
        )
      )
        return { success: false };
      return this.db.transaction(() => {
        if (expectedAccountId !== this.activeAccountId) return { success: false };
        const conversation = this._getOwnedConversation(id);
        if (!conversation || conversation.deleted_at) return { success: false };
        let privateContent = deviceOnly === true;
        for (const reference of notes) {
          const note = this.getNote(reference.id);
          if (!note || note.deleted_at) return { success: false };
          // Include the pinned placement of the content just read, even if it moved meanwhile.
          const spaces = [note.space_id, reference.space_id].map((spaceId) =>
            this.getSpace(spaceId)
          );
          if (spaces.some((space) => !space)) return { success: false };
          if (spaces.some((space) => space.kind === "private")) privateContent = true;
        }
        if (privateContent) {
          this.db.prepare("UPDATE agent_conversations SET device_only = 1 WHERE id = ?").run(id);
        }
        return { success: true };
      })();
    } catch (error) {
      debugLogger.error("Error protecting conversation", { error: error.message }, "database");
      throw error;
    }
  }

  hardDeleteConversation(id, fromCloud = false) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._ownedRowScope("agent_conversations");
      const cloudGuard = fromCloud ? "AND (device_only = 0 OR deleted_at IS NOT NULL)" : "";
      const owned = this.db
        .prepare(`SELECT 1 FROM agent_conversations WHERE id = ? ${cloudGuard} AND ${scope.sql}`)
        .get(id, ...scope.params);
      if (!owned) return { success: false };
      this.db.prepare("DELETE FROM agent_messages WHERE conversation_id = ?").run(id);
      const result = this.db.prepare("DELETE FROM agent_conversations WHERE id = ?").run(id);
      return { success: result.changes > 0 };
    } catch (error) {
      debugLogger.error("Error hard deleting conversation", { error: error.message }, "database");
      throw error;
    }
  }

  getNotesWithUnmappedSpeakers() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("notes");
      return this.db
        .prepare(
          `SELECT DISTINCT nse.note_id
          FROM note_speaker_embeddings nse
          JOIN notes ON notes.id = nse.note_id
          LEFT JOIN speaker_mappings sm ON nse.note_id = sm.note_id AND nse.speaker_id = sm.speaker_id
          WHERE sm.note_id IS NULL AND ${accountScope.sql}`
        )
        .all(...accountScope.params)
        .map((row) => row.note_id);
    } catch (error) {
      debugLogger.error(
        "Error getting notes with unmapped speakers",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  removeSpeakerMapping(noteId, speakerId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return { success: false };
      this.db
        .prepare("DELETE FROM speaker_mappings WHERE note_id = ? AND speaker_id = ?")
        .run(noteId, speakerId);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error removing speaker mapping", { error: error.message }, "database");
      throw error;
    }
  }
}

// Legacy database entry points run on the same connection as the sync journal.
// Classify at the boundary so nested repairs, cascades and cloud acknowledgements
// inherit the origin, including when called after startup.
const syncOrigins = {
  private_rehome: ["_mergePrivateSpace", "_rehomeStrandedPrivateNotes"],
  account_change: [
    "_claimProvenStandInNotes",
    "_claimStandInNotes",
    "_placeStandInNote",
    "_moveAccountsOutOfStandIn",
    "resolveStandInOwnership",
    "moveDeviceNotesToPrivate",
    "deleteAccountData",
  ],
  sign_in: [
    "claimSignedOutLocalRows",
    "claimLegacyRowsOfOnlyAccount",
    "claimSignedOutPrivateNotes",
  ],
  maintenance: [
    "ensureDefaultFolders",
    "ensureAccountDefaultFolders",
    "purgeSpace",
    "_removeNeverSyncedTombstones",
    "mergeDuplicateCloudNotes",
    "deleteTranscriptionsExpiredBefore",
    "seedDictionary",
    "seedSnippets",
    "bindDefaultPrivateSpace",
    "relocatePrivateSpace",
    "_releaseOutOfScopeChildNotes",
  ],
  remote: [
    "upsertNoteFromCloud",
    "upsertFolderFromCloud",
    "restoreFolderAfterDeniedDelete",
    "keepTranscriptOnDeletedNote",
    "acknowledgeFolderCreate",
    "forkFolderIdentity",
    "updateNoteShareState",
  ],
};
for (const [origin, methods] of Object.entries(syncOrigins)) {
  for (const method of methods) {
    const original = DatabaseManager.prototype[method];
    DatabaseManager.prototype[method] = function (...args) {
      const journal = require("./sync/journal");
      const run = () => original.apply(this, args);
      if (!journal.hasJournal(this.db)) return run();
      if (origin === "sign_in" && !this.activeAccountId) return run();
      if (origin === "account_change" || origin === "sign_in")
        return journal.withAccountChange(this.db, run, {
          deleting: method === "deleteAccountData",
        });
      return journal.withOrigin(this.db, origin, run);
    };
  }
}

module.exports = DatabaseManager;
