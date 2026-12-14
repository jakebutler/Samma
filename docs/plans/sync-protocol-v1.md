# Samma Sync protocol v1: phase 0 contract

This is the binding contract between the Postgres backend (`resources/sync/`) and the Mac's sync engine (`src/helpers/sync/`). The design and its reasons are in `docs/plans/supabase-sync.md` (§ references below point there). When this file and the design disagree, **this file wins for phase 0**; raise the disagreement instead of improvising.

Phase 0 scope: notes and folders, blobs, inventory, export. **Not in phase 0**: invites, the before-user-created hook, pairing, moves, library policy, Realtime, Samma Cloud, the Supabase JS transport, any UI. Tables and columns for later features may exist but no function for them ships.

Postgres compatibility: the SQL must run on **PostgreSQL 14** (local tests use Homebrew Postgres 14) and on Supabase's Postgres 15/17. Don't use `MERGE`, `security_invoker` views, `SQL/JSON` constructors (`JSON_OBJECT(...)`), or other 15+ features. `sha256(bytea)` (PG 11+) is fine; don't depend on `pgcrypto`.

---

## 1. Conventions

- Ids are lowercase UUID strings. Hashes are lowercase hex SHA-256.
- Every function lives in schema `public`, is named `samma_*`, takes typed arguments and returns one `jsonb`. Protocol outcomes are **returned**, never raised: `{"status": "ok", ...}` or `{"status": "<code>", ...}`. Only "you are not a device" is raised (§2).
- **Canonical JSON** (used for `request_hash` and content hashes on the Mac): UTF-8 JSON with object keys sorted by UTF-16 code unit order, no whitespace, numbers as JavaScript `JSON.stringify` prints them. Implemented once in `src/helpers/sync/canonicalJson.js`.
- `request_hash` = sha256 hex of canonical JSON of the `items` array as sent. The server stores and compares it; it doesn't recompute it.
- Batch-level status codes: `ok`, `stale_epoch`, `moved_or_frozen`, `batch_hash_mismatch`, `batch_too_old`, `batch_out_of_order`, `writer_too_old`, `too_large`, `invalid_request`. Item outcomes: `applied`, `equivalent`, `conflict`, `rejected`.

## 2. Identity of the caller

`samma.caller()` (internal, not callable by clients) resolves the request to `(library_id, device_id)`:

- `uid := auth.uid()`; `session := (current_setting('request.jwt.claims', true)::jsonb ->> 'session_id')::uuid`.
- There must be exactly one row in `samma.devices` with `auth_user_id = uid`, `removed_at is null`, and (`auth_session_id is null` or `auth_session_id = session`), whose library has `state <> 'erased'`.
- Otherwise: `raise exception 'samma:not_a_device' using errcode = '42501'`.

Every `samma_*` function calls it first. Every function also takes `p_epoch int`; if it doesn't equal the library's epoch it returns `{"status":"stale_epoch","epoch":<current>}` and does nothing else. A library in state `frozen` or `moved` returns `{"status":"moved_or_frozen","state":...,"moved_to":...}` from `samma_push` and `samma_put_blob_chunks`; reads still work.

In phase 0 a device is created directly by the test harness or a developer script running as the database owner (`samma.dev_enrol(library_id, auth_user_id, auth_session_id, name) returns device_id`, revoked from every client role). Invites replace this in phase 1.

## 3. Tables (schema `samma`)

As design §6.1, with these exact phase 0 columns (add indexes and checks as needed):

```
instance(instance_id uuid pk, schema_version int, mode text check in ('own','cloud'),
         min_writer_version int default 1, enrollment_open bool default true, created_at timestamptz)
         -- exactly one row
libraries(library_id uuid pk, epoch int default 1, state text default 'active'
          check in ('active','frozen','moved','erased'), moved_to jsonb, policy jsonb default '{}',
          last_seq bigint default 0, chain_head text default '', created_at timestamptz)
devices(device_id uuid pk, library_id uuid fk, auth_user_id uuid, auth_session_id uuid, name text,
        model text, app_version text, writer_version int, enrolled_at, last_seen_at, removed_at)
writer_receipts(library_id, writer_id uuid, last_batch_no bigint, request_hash text,
                outcome jsonb, at timestamptz, pk (library_id, writer_id))
items(library_id, id uuid, entity text, seq bigint, lifecycle_rev bigint, deleted_at timestamptz,
      fields jsonb default '{}', field_revs jsonb default '{}', origin jsonb, created_at,
      pk (library_id, id))  -- index (library_id, seq)
changes(library_id, seq bigint, item_id uuid, chain text, pk (library_id, seq))
blobs(library_id, hash text, size bigint, chunk_count int, complete bool default false, created_at,
      pk (library_id, hash))
blob_chunks(library_id, hash text, n int, bytes bytea, pk (library_id, hash, n))
schema_migrations(version int pk, name text, checksum text, applied_at timestamptz, applied_by text)
```

- `seq` values are allocated from `libraries.last_seq` while holding that library row's lock (`select ... for update`), one per changed item, so they are gapless and commit in order per library.
- `changes` gets one row per allocated seq: `chain = sha256_hex(prev_chain || ':' || seq || ':' || item_id || ':' || content_hash)` where `prev_chain` is `libraries.chain_head` (empty string at first) and `content_hash` = sha256 hex of `items` row's `jsonb_build_object('entity',entity,'deleted',deleted_at is not null,'fields',fields)::text`. `chain_head` is updated to the new chain. This lets a Mac detect that the server went backwards (§6).
- Deleting an item empties `fields` and `field_revs`, sets `deleted_at`, and is otherwise an ordinary change (new `seq`, new `lifecycle_rev = seq`).

## 4. Permissions

Exactly as design §7.1, concretely:

- Roles created by the migration (`if not exists`): `samma_api` (nologin, owns the `samma_*` client functions and nothing else), `samma_admin` (nologin, owns `samma.caller()`, `dev_enrol` and any function that must read `devices` regardless of library). Neither has `BYPASSRLS`. The migration grants each role to the installing role so it can `alter function ... owner to`.
- No privileges on any `samma` table, sequence or function for `PUBLIC`, `anon`, `authenticated` or `service_role`. `usage` on schema `samma` only for `samma_api` and `samma_admin`.
- `authenticated` gets `EXECUTE` on the public `samma_*` functions and nothing else; `revoke execute ... from public, anon` on every one of them, in the same migration.
- Every function: `security definer`, `set search_path = ''`, fully qualified names.
- Row-level security is enabled **and forced** on every `samma` table. `samma_api` has policies limited to `library_id = samma.caller_library()` (a `samma_admin`-owned definer function), so a bug in a client function can't reach another library. `samma_admin` has the policies it needs on `devices` and `libraries`.

Local tests stub Supabase (`test/sync/db/supabaseStub.sql`, never shipped): roles `anon`, `authenticated`, `service_role` (nologin), the installing role `postgres`-like owner, schema `auth` with `auth.uid()` = `(current_setting('request.jwt.claims', true)::jsonb ->> 'sub')::uuid`, `auth.users(id uuid pk)` and `auth.sessions(id uuid pk, user_id uuid)`. A client call in tests is: `begin; set local role authenticated; select set_config('request.jwt.claims', '{"sub":"…","session_id":"…","role":"authenticated"}', true); select public.samma_…(…); commit;`.

## 5. Functions

### `samma_hello(p_epoch int, p_device jsonb, p_cursor bigint default null, p_chain text default null) → jsonb`

`p_device`: `{"name", "model", "app_version", "writer_version"}`. Updates the caller's device row (those fields, `last_seen_at`). Skips the epoch check (a Mac with a stale epoch must still learn the current one), so `p_epoch` is informational. Returns:

```
{"status":"ok","library_id","instance_id","epoch","state","moved_to","schema_version",
 "min_writer_version","last_seq","chain_head","device_id","storage_bytes",
 "cursor_ok": null | true | false}
```

`cursor_ok` is null when `p_cursor` is null; true when `p_cursor = 0` and `p_chain` is `''`, or when `changes` has a row at `p_cursor` whose `chain = p_chain`; false otherwise (including `p_cursor > last_seq`).

### `samma_push(p_epoch int, p_writer_id uuid, p_writer_version int, p_batch_no bigint, p_request_hash text, p_items jsonb) → jsonb`

Order of checks: caller → epoch → state → `p_writer_version < min_writer_version` gives `writer_too_old` → size limits (`too_large`: more than 200 items, or `pg_column_size(p_items) > 2 MB`, or any single field value over 64 KB as text) → receipt:

- Receipt row exists and `p_batch_no = last_batch_no`: if `p_request_hash = request_hash` return the stored `outcome` unchanged; else `{"status":"batch_hash_mismatch"}`.
- `p_batch_no < last_batch_no`: `{"status":"batch_too_old","last_batch_no"}`.
- `p_batch_no <> last_batch_no + 1` (or `<> 1` with no receipt): `{"status":"batch_out_of_order","expected_batch_no"}`.

Then lock the library row and apply each item in its own savepoint (PL/pgSQL `begin ... exception ... end` block). An item:

```
{"id": uuid, "entity": "note"|"folder"|…, "op": "create"|"patch"|"delete",
 "expected": {"lifecycle_rev": int, "seq": int, "fields": {"<field>": int}},
 "set": {"<field>": <json>}, "clear": ["<field>"], "origin": {"device_id","client_time"}}
```

Validation (outcome `rejected` with `code`): unknown `op`; missing `id`/`entity`; a field in both `set` and `clear`; a `set` value of the form `{"$blob": hash, "size": n}` whose blob isn't `complete` in this library (`code: "blob_missing"`); `entity` differing from the stored item's (`entity_mismatch`); for `entity = 'folder'`, the folder graph rules (§5.1).

- **create** (`expected.lifecycle_rev` must be 0): absent → insert with `fields = set`, every set field's rev = new seq, `lifecycle_rev = seq` → `applied`. Present, not deleted, and `fields = set` (jsonb equality) → `equivalent`. Otherwise → `conflict`.
- **patch**: item absent → `rejected`, `code: "not_found"`. `lifecycle_rev <> expected.lifecycle_rev` (includes deleted) → `conflict`. Any field in `set ∪ clear` whose current rev (absent = 0) `<> expected.fields[field]` (absent = 0) → `conflict`. Otherwise apply: set fields take the new value; cleared fields are **removed** from `fields` and get rev = new seq in `field_revs` (a clear is a change with a revision); fields not named are untouched → `applied`. A patch that changes nothing (all values equal) is `equivalent` and allocates no seq.
- **delete**: item absent → `rejected`, `not_found`. Already deleted → `equivalent`. `seq <> expected.seq` → `conflict` (anything changed since the Mac's shadow blocks a delete). Otherwise tombstone → `applied`.

Result per item:

```
applied:    {"id","outcome":"applied","seq","prior_seq","lifecycle_rev","field_revs":{only fields this op set or cleared}}
equivalent: {"id","outcome":"equivalent","seq","lifecycle_rev","field_revs":{same subset, current values}}
conflict:   {"id","outcome":"conflict","server":{"entity","seq","lifecycle_rev","deleted",
             "fields","field_revs","origin"}}
rejected:   {"id","outcome":"rejected","code","detail"?}
```

`prior_seq` is the item's `seq` before this op (0 for a create). The whole response is `{"status":"ok","batch_no","results":[…],"last_seq"}`. It is stored as the receipt's `outcome` (with `last_batch_no`, `request_hash`) in the same transaction, and returned byte-identical on a duplicate.

#### 5.1 Folder rules (server-checked inside push, under the lock)

A folder's fields: `name` (text, required on create), `parent_id` (uuid or absent), `sort_order` (number), `default_key` (text or absent). After applying the item, considering live (non-deleted) folders of the library: `parent_id` must reference a live folder; that parent must have no `parent_id` (one level of nesting); a folder that has live children can't get a `parent_id`; no cycles. Names must be unique case-insensitively (`lower()`) among live folders of the whole library. A violation of the structural rules → `rejected`, `code: "folder_graph"`. A name clash on create or rename doesn't reject: the server appends `" (2)"`, `" (3)"`, … to the incoming name, so every Mac ends with the same name; the result then includes `"fields":{"name": "<final>"}`. A server-generated name receives the operation revision even when the request only patched another field. Built-ins with the same default key use the same library-scoped UUIDv5 identity. Concurrent creates converge via equivalent or conflict receipts. A duplicate key under another id is rejected with `default_key_mismatch`.

A folder delete doesn't cascade on the server. The app’s user delete also journals deletes for its known in-scope children. Receiving Macs release surviving notes, including concurrent additions, to root when they apply the folder tombstone (design §9.4).

### `samma_pull(p_epoch int, p_cursor bigint, p_max_items int default 500, p_max_bytes int default 4000000) → jsonb`

One SQL statement (a single `select` building the result) so the page, epoch and head come from one snapshot. Returns items with `seq > p_cursor` ordered by `seq`, stopping before either limit (bytes = running sum of `pg_column_size(fields)`), but **always at least one item** if any exist:

```
{"status":"ok","epoch","last_seq","items":[{"id","entity","seq","lifecycle_rev","deleted",
  "fields","field_revs","origin"}],"next_cursor","next_chain","more": bool}
```

`next_cursor` = last returned item's `seq` (or `p_cursor` if none); `next_chain` = `changes.chain` at `next_cursor` (`''` at 0). `more` = whether items exist beyond `next_cursor`.

### `samma_put_blob_chunks(p_epoch int, p_hash text, p_size bigint, p_chunk_count int, p_chunks jsonb) → jsonb`

`p_chunks`: `[{"n": int, "data": base64}]`, each chunk exactly 1,048,576 bytes except the last. Max blob size 50 MB (`too_large`). Idempotent: inserting a chunk that exists is a no-op. When all chunks are present, verify `sha256(string_agg(bytes order by n)) = p_hash`; on success mark `complete`, on failure delete the chunks and return `{"status":"invalid_request","code":"hash_mismatch"}`. Returns `{"status":"ok","complete": bool, "missing":[n…]}`.

### `samma_get_blob(p_epoch int, p_hash text, p_from_chunk int default 0, p_max_chunks int default 4) → jsonb`

`{"status":"ok","size","chunk_count","chunks":[{"n","data"}]}`, or `{"status":"not_found"}` if absent or incomplete.

### `samma_inventory(p_epoch int, p_after_id uuid default null, p_limit int default 1000) → jsonb`

Keyset page over all items (tombstones included) ordered by `id`: `{"status":"ok","last_seq","items":[{"id","entity","seq","lifecycle_rev","deleted","content_hash"}],"next_after_id": uuid|null}`. `content_hash` as defined in §3. The Mac reads `last_seq` from the first page as `as_of`; items changed later simply show their newer state and are delivered again by pull.

## 6. Mac side

### 6.1 Local tables

As design §6.3, created by `src/helpers/sync/localSchema.js`, called from `database.js` init after all other migrations, at application schema version 6, then set to 7. Subsequent opens check the independent SQLite version in `sync_meta`. An upgrade migrates existing journal state and reinstalls membership triggers for a bound database in one transaction. An unbound database installs those triggers atomically with its first binding. `sync_binding` has at most one row in phase 0 and also stores `chain` (the `next_chain` matching `cursor`) and `next_batch_no`.

### 6.2 Origins and the journal

- `db.function("sync_origin", …)` returns the current origin string from a JS variable; `withOrigin(origin, fn)` sets it, runs `fn` inside `db.transaction`, and restores it in `finally`. No `await` inside. Default origin `user`.
- `db.function("sync_bound", …)` returns 1 while a binding is active.
- An item is a member only while its row is in a live Private space (`kind='private'`) owned by the binding's account. Membership follows maintenance moves only within that set. SQLite records the space owner's `account_id` when binding, including NULL for the signed-out stand-in. Existing bindings inherit their recorded space's owner on upgrade. Negative local IDs represent outstanding library identities with no attached editor row. Every member row carries the binding's `account_id`, including rows pulled from other Macs and pre-attribution rows imported from the bound Private, so account deletion erases them with the account rather than moving them to the signed-out stand-in.
- While active, user inserts and moves into the bound Private enrol the row and its required parent folders. Member edits and deletes increment its dirty generation. A user departure to another same-account Private, or a teamspace departure by any origin, keeps the local destination and journals a revision-checked library delete. An explicit return after such a departure gets a fresh identity.
- Within the same account, a maintenance move of the last member note can retarget enrolment. Retiring the bound Private transfers enrolment to its same-account successor. Merging another Private into the bound one enrols arrivals and their required parent folders.
- An active-account switch that puts the binding outside the new account's scope suspends the binding. An account operation such as a sign-in claim, ownership lookup, “Move to my Private”, or account deletion suspends it only when it actually moves, rescopes, or erases a member or the bound Private. Moving a member to another account's Private or changing its space's owner also suspends it. SQLite persists `state='suspended', reason='account_change'` in the editor transaction. Empty claims and negative ownership checks leave the binding generation alone.
- Suspension pauses network requests and incoming changes. A change of binding generation fences responses already in flight, including across a resume. Account maintenance cannot enrol rows, retarget the binding, or publish a deletion. Account erasure detaches the identities it erases locally. Both `status()` and `syncUntilQuiet()` report suspension and its reason.
- User changes to existing members continue to journal while suspended. Edits, hard and soft deletes, trash restores, and user departures to a teamspace retain their ordinary meanings. Unrelated rows await explicit import. A restore before the delete is frozen retains the identity. Once a delete is frozen or acknowledged, restoring preserves the editor row under a fresh library identity while its original library delete settles. Restoring a folder journals its still-attached member children in the same transaction. A peer releasing a note to root upon receiving the original tombstone does not undo its placement in the replacement folder. If a live subfolder blocks the original delete, the Mac clears its server parent link, retires the old folder, then publishes the replacement and its links under the original name. Frozen requests and dirty generations survive restarts. SQLite sync schema v5 repairs missing account attribution on bound Private members. Resume also repairs these members. Schema v4 installs these rules on existing bindings and converts an older v2 split claim to suspension.
- To resume, call `await engine.resume(spaceId)` with a live Private space. The transaction imports its live rows, preserves eligible existing members and their shadows, and keeps pending user deletes for both hard-deleted and trashed rows, including a trash entry outside the selected account. Only the library tombstone follows that entry across accounts. Other missing live members and rows outside the chosen account detach locally. Normal pull and revision-checked push merge retained work by identity. Frozen batches containing detached identities are archived and retained edits and deletes are rebuilt under a new writer. An already committed request can be observed on the server even when its reply arrived after suspension.
- Origin `merge` writes are journaled by the merge code explicitly, in the same transaction.

### 6.3 Field maps

`note` item fields ← local `notes` columns: `title`, `body` ← `content`, `note_type`, `folder_id` ← folder's `client_folder_id` (absent when NULL), `participants` (parsed JSON array), `people_present` (parsed JSON array of `{ personId, name }`), `calendar_event_id`, `meeting_type`, `audio_duration_seconds`, `created_at`, and the `summary` group as one field `summary` = `{"enhanced_content","enhancement_prompt","enhancement_template_id","enhanced_at_content_hash"}` (absent when all four are null). Any value over 64 KB as text is uploaded as a blob first and sent as `{"$blob": hash, "size": n}`.

`folder` item fields ← `folders`: `name`, `parent_id` ← parent's `client_folder_id`, `sort_order`, `default_key` (the built-in folder's stable key when `is_default`, else absent).

Binding requires `getPrivateSpaceId()` to identify a live Private space. Reopening an engine uses the stored `space_id`. Remote inserts use this space. Remote updates preserve local placement. When a member and its library parent occupy different local Private spaces, the editor shows the member at root and sync retains the parent ID as a deferred link. It resolves the link once both rows occupy the same Private. Seeded folders persist their built-in key across renames.

SQLite sync schema v6 adds four account-scoped entities. Membership requires `row.account_id IS binding.account_id`. A NULL owner matches a signed-out binding. History, words and snippets marked `legacy_unattributed` need a proven account before import. New bindings and v5 upgrades leave existing rows for explicit import.

| Entity            | Library identity                                                                               | Fields from the editor                                                                                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dictation`       | `transcriptions.client_transcription_id`                                                       | `text`, `raw_text`, `provider`, `model`, `audio_duration_ms`, `status`, `created_at`. Local SQLite has no language column. Audio, its local metadata flag and file paths stay on the Mac. |
| `dictionary_word` | First life `uuidv5(library_id, "dict:" + fold_key(word))`                                      | `custom_dictionary.word`, `source`                                                                                                                                                        |
| `snippet`         | First life `uuidv5(library_id, "snippet:" + fold_key(trigger))`                                | `snippets.trigger`, `body` ← `replacement`                                                                                                                                                |
| `template`        | Custom `actions.client_id`, edited built-in `uuidv5(library_id, "builtin:" + translation_key)` | `kind`, `name`, `description`, `prompt`, `sections` (parsed JSON), `icon`, `sort_order`, `output`                                                                                         |

`fold_key` uses the editor’s Unicode lowercase conversion. A deleted word or trigger takes its next life at `uuidv5(library_id, "reentry:" + previous_id)`. Walk past each known tombstone or pending local delete. A create that encounters a previously unseen tombstone repeats the walk and retries under the new identity. Renaming a trigger across folds deletes the old identity and creates the new one. A live pull attaches to the existing row for that account and fold. If several live identities share the fold, the lexicographically lowest UUID represents it locally. The other snapshots remain in the shadow and export.

An incoming edited built-in updates its account’s built-in row by stable key and keeps that key available to the editor. Stock seeding and launch-time order updates run under maintenance origin. Snippet bodies and template prompts use scalar conflict decisions. A dictation tombstone with `origin.reason = "library_purge"` detaches the local row. Local history retention also detaches membership.

SQLite sync schema v7 records the policy and its revision on the binding. While history is off, ordinary dictation changes stay journaled with a `policy_paused` hold. A confirmed purge persists its intent, finishes pulling, then queues revision-checked deletes for live dictation shadows. Acknowledgement and pull both detach the local copy. When history resumes, each Mac releases the holds and assigns detached live rows the next `reentry:` identity before applying peer uploads. Earlier clients can still upload history while it is off.

### 6.4 Transport interface

```js
/** @typedef {object} SyncTransport
 * hello(epoch, device, cursor, chain) → Promise<object>
 * setPolicy({ epoch, expectedRev, policy }) → Promise<object>
 * push({ epoch, writerId, writerVersion, batchNo, requestHash, items }) → Promise<object>
 * pull({ epoch, cursor, maxItems, maxBytes }) → Promise<object>
 * putBlobChunks({ epoch, hash, size, chunkCount, chunks }) → Promise<object>
 * getBlob({ epoch, hash, fromChunk, maxChunks }) → Promise<object>
 * inventory({ epoch, afterId, limit }) → Promise<object>
 * listDevices() → Promise<Array<object>>
 * redeem(code, name) → Promise<object>
 * moveFreeze({ epoch, moveId, target }) → Promise<object>
 * moveExport({ epoch, moveId, afterSeq, limit }) → Promise<object>
 * moveReceipts({ epoch, moveId }) → Promise<object>
 * moveBlobs({ epoch, moveId, afterHash, limit }) → Promise<object>
 * moveDigest({ epoch, moveId }) → Promise<object>
 * moveFinish({ epoch, moveId, movedTo }) → Promise<object>
 * moveAbort({ epoch, moveId }) → Promise<object>
 * movePurge({ moveId, confirm }) → Promise<object>
 * moveAdopt({ moveId, libraryId, source }) → Promise<object>
 * moveImport({ moveId, items, changes }) → Promise<object>
 * moveImportReceipts({ moveId, receipts }) → Promise<object>
 * movePutBlobChunks({ moveId, hash, size, chunkCount, chunks }) → Promise<object>
 * moveDigestTarget({ moveId }) → Promise<object>
 * moveCreateInvites({ moveId, deviceIds }) → Promise<object>
 * moveActivate({ moveId, sourceDigest, cutoffSeq, chainHead, epoch }) → Promise<object>
 * moveCancel({ moveId }) → Promise<object>
 * moveStatus({ moveId }) → Promise<object>
 * Network failure: reject with an Error whose `code` is "network". Lost reply after commit is
 * indistinguishable from network failure and must be safe to retry.
 */
```

Phase 0 ships two: `pgTransport.js` (real Postgres via `pg`, used by tests and the simulator) and `test/sync/fakeServer.js` (in-memory, same semantics, for fast unit tests). Phase 1 adds the Supabase transport.

### 6.5 Engine API

`createSyncEngine({ db, transport, binding, now, uuid })` → `{ pushOnce(), pullOnce(), syncUntilQuiet({ maxRounds }), reconcile(), status(), importLocal(rows), resume(spaceId), setPolicy({ dictation_history }), purgeHistory({ deviceId, policyRev }) }`. Each transport call has a configurable deadline (`timeoutMs`, default 30 seconds). Expiry reports `network` and releases the connection mutex. The Postgres transport also bounds pool acquisition, client queries and server statements. Retries use the stored request bytes. Scheduling lives elsewhere.

Push, pull and reconcile share a connection mutex and read the active binding when their turn starts. A change to the binding invalidates outstanding replies, including when the same identity is rebound. Pulls park snapshots of in-flight items durably in the inbox before advancing the cursor. Acknowledgement replays newer snapshots against the acknowledged shadow. Parking a newer snapshot preserves the original visible merge base. A change of epoch triggers a fresh hello and full pull. When the cursor chain still verifies, the Mac keeps its writer and frozen request, parks incoming snapshots for in-flight items and replays the request against the new epoch.

Hello verifies the later of the pull cursor and the newest retained chain checkpoint, including one derived from an acknowledged push. A verified chain covers every earlier sequence. The Mac records the highest revision it knows for each shadow, including a field acknowledged before intervening changes were pulled. For acknowledgements beyond the verified chain, pull checks item identity, lifecycle, field revisions and values. A later committed edit may advance a revision. A missing item, a reused sequence, a revision going backwards, or different content at the same revision triggers regression reconciliation. If verification fails or the server head is below a shadow sequence, the Mac discards the old timeline’s in-flight operations and inbox, and reads the restored inventory and items. It retains acknowledged wire snapshots and chain checkpoints in `sync_history`. It verifies earlier checkpoints with hello to find the shared prefix. Each restored item is three-way merged against its last known snapshot in that prefix, using field revisions in the verified prefix as additional evidence. For older databases, the Mac reconstructs checkpoints from complete retained receipts. If a differing field has no provable shared base, the committed value stays primary and the normal conflict decision or body variant retains the local value. A regression decision also retains the divergent acknowledged and server snapshots. The restored server supplies the new revisions. Ordinary scalar decisions and body variants preserve losing edits. Only remaining local differences are pushed under a fresh writer. A missing live member is recreated. A missing, locally deleted note stays deleted locally and consumes no server write or blob upload. An explicit archive import can restore an exported tombstone using a content-free placeholder. A local delete before a create ever enters a batch drops the unsent edit. If a clone later publishes that identity, the delete can then synchronize.

A refused push consumes no server batch number. The Mac keeps the abandoned request for audit and starts replacement batches at number 1 under a fresh writer. It replays parked snapshots before freezing replacements against current local edits.

| Push status                                                  | Mac behavior                                                                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `too_large`                                                  | Split the original items in halves. A refused singleton gets an item decision and stays dirty and held.            |
| `invalid_request`                                            | Record the batch decision and isolate its items into singletons. Hold a refused singleton and record its decision. |
| `batch_hash_mismatch`, `batch_too_old`, `batch_out_of_order` | Abandon the conflicting writer sequence, rotate the writer and freeze outstanding edits again.                     |
| `writer_too_old`                                             | Keep the request queued. State becomes `update_required`. A newer writer version can retry.                        |
| `moved_or_frozen`                                            | Keep the exact request queued and report `library_frozen`. Retry when the library accepts writes again.            |
| `stale_epoch`                                                | Repeat hello, verify the instance and library, and reconcile against the reported epoch before writing again.      |

Both write-blocked states allow pulls. Split groups and item holds survive restart. An item-level rejection holds the frozen generation with its server code and records one decision per item and code. A later local generation stays eligible. A `folder_graph` rejection holds the parent delete while repair queues eligible surviving children. A child leaving the parent on the server releases the hold. A child already moved elsewhere keeps its new placement. A `blob_missing` rejection reuploads and retries once per generation, including across restart. A missing local blob or incomplete upload holds affected items before push and releases the other items for a replacement batch. An incomplete upload is eligible for retry at the next `pushOnce` or `syncUntilQuiet` invocation. Internal rounds of the same invocation leave it held. A sent request with an ambiguous reply replays its exact bytes to retrieve its receipt. Editing a held generation releases it for another attempt. Other items continue syncing. `status()` includes `state`, the total dirty count, `held` and counts by reason in `heldReasons`, and the queued blocked item count and reason in `blocked` and `blockedReason`. It also reports inbox counts by reason in `inboxReasons`. After all available pages, blobs and acknowledgements are processed, unresolved inbox work returns `inbox_pending`. When only held outbound items remain, `syncUntilQuiet()` returns `outbound_held` with their counts by reason unless all holds are `policy_paused`, in which case the round is quiet. The service reports `policyPaused` separately from errors.

Concurrent changes are checked per field. A server field revision newer than the merge base counts as a change even if an intervening edit was reverted to the base value. During restore reconciliation this comparison applies only to a base witnessed within the verified shared cursor. A snapshot sequence alone cannot witness a field revision. If neither side witnesses the revision in the shared prefix and the restored value equals the Mac’s acknowledged value, the offline edit uses that value as its base, including when a peer replayed a lost write at a higher revision. If a local edit diverges from that restored value, scalar conflicts retain the committed value and record the local edit in a decision. For a reverted body, the intermediate edits cannot be located in the final Markdown, so a variant preserves the divergent local body.

### 6.6 Variant ids

- Losing concurrent edit during push: `uuidv5(library_id, "variant:" + item_id + ":" + writer_id + ":" + batch_no)`.
- Edit that lost to a delete during push, created by the editing Mac: `uuidv5(library_id, "recovered:" + item_id + ":" + writer_id + ":" + batch_no)`.
- Remote edit that lost to a local delete, created by the deleting Mac: `uuidv5(library_id, "recovered:" + item_id + ":seq:" + server.seq)`.

- On pull, a losing local edit uses `uuidv5(library_id, kind + ":" + item_id + ":seq:" + server.seq + ":" + sha256(canonicalJson(losingFields)))`, with `kind` equal to `variant` or `recovered`. The hash covers the complete decoded losing fields before adding the display title prefix. Clones that pull the same conflict create the same item. An equal create returns `equivalent` at the existing sequence.

- The Mac retains the generated fields with each pending variant or recovery. If a peer publishes that identity first, its current fields or tombstone supersede an unchanged local copy. A local edit made before first acknowledgement merges against the generated fields. The server creation revision is the initial revision for that comparison. Both pull and create-conflict receipts use this rule. Cancelling an unpublished generated create retains its generated fields. If a clone publishes the same content, send only the local tombstone. A peer edit that differs from the generated fields still gets a recovery copy.

### Device enrollment over HTTP

On an own project, anonymous signup sends the invite in `data.samma_invite`. The auth hook checks its SHA-256 digest, expiry and redemption state. The authenticated client calls `samma_redeem_invite(p_code,p_name)` to bind its user and session to one device. A retry by the same live session returns the original binding. Redeeming clears the invite from user metadata. The enrolled client uses `samma_create_invite()`, `samma_devices()` and `samma_remove_device(p_device_id)` for pairing and removal. A removed session receives SQLSTATE 42501 with `samma:not_a_device` on subsequent device calls.

The Phase 1 HTTP client requires `schema_version >= 5` in hello before exchanging items. An older backend reports `upgrade_needed` locally. Backend care can apply the bundled migrations under management authority.

### Cloud enrollment, limits and deletion (schema 9)

After email OTP verification, call `samma_cloud_enroll(p_device)` with the user's JWT. A confirmed email user and a live session with OTP in its JWT authentication methods are required. Any password method disqualifies the session. The creation hook sees the email provider for both signup flows and has no trusted session authentication method. The response contains `instance_id`, `library_id`, `device_id` and `epoch`. Retrying the session returns its device. A second session gets a separate device in the same library. Registration failures carry the SQL message prefix `samma:` and codes `email_required`, `enrollment_closed`, `device_limit` or `library_erased`. Invite-based anonymous pairing uses the existing redemption RPC. Device removal revokes that session and preserves the email account.

Cloud push and chunk upload share a fixed UTC-minute request budget. `rate_limited` permits retry in the next minute. `library_full` rolls back the entire write and leaves the batch number available. The quota counts live items and blobs, including incomplete uploads. Clients hold refused non-delete generations, send pending deletes, and retry held changes after a deletion. Reads and export remain available.

POST `{ "confirm": true, "delete_account": false }` to `samma-cloud-delete` with the owner's enrolled email session. Erase serializes with writes, advances the epoch, retains an erased library marker, and purges content. Calls from paired anonymous users cannot erase. An erased session receives `samma:not_a_device` on sync and cannot recreate the library by enrolling. Only a session created after the erase timestamp can enroll a fresh library. When account deletion is requested, the Edge Function deletes the auth user after erase commits. Retry with the same owner session after `account_delete_pending`.

## 7. Library policy and Realtime (schema 10)

`samma.libraries` gains `policy_rev bigint not null default 0`. A successful `samma_hello(p_epoch int, p_device jsonb, p_cursor bigint default null, p_chain text default null)` adds `policy` and `policy_rev` to its existing response. **A missing key means the category is on, except `syncVoiceSamples`.** The initial `{}` enables every other category, including dictation history, and leaves voice samples on the device. `syncVoiceSamples` syncs samples only when it is exactly `true`, and never on Samma Cloud until those samples are end-to-end encrypted.

`public.samma_set_policy(p_epoch int, p_expected_rev bigint, p_policy jsonb) → jsonb` replaces the entire library policy. Only `authenticated` can call this `samma_api`-owned definer RPC. It resolves the device with `samma.caller()` (§2). On Cloud, each request then consumes the same per-library minute budget as push and chunk upload. An exhausted budget returns `{"status":"rate_limited"}`. The HTTP transport maps this to a `rate_limited` error as for push.

The server holds the library row lock throughout these steps.

1. A different epoch returns `{"status":"stale_epoch","epoch":<current>}`.
2. A frozen or moved library returns `{"status":"moved_or_frozen","state","moved_to"}`.
3. The policy must be a JSON object containing only boolean values. Its PostgreSQL `jsonb::text` representation must be at most 4,096 UTF-8 bytes. Otherwise the server returns `{"status":"invalid_request","code":"invalid_policy"}`.
4. A revision mismatch (including a null expected revision) returns `{"status":"conflict","policy","policy_rev"}` with the current pair.
5. A match stores the replacement and increments `policy_rev` even for an identical policy. It returns `{"status":"ok","policy","policy_rev"}` with the new pair. Policy changes allocate no item sequence.

Each new push batch with at least one applied item sends one private `changed` event on `samma:lib:<library_id>` with `{"seq":<last_seq>,"device_id":<caller device>}`. A receipt replay or a batch that allocates no sequence sends nothing. Each successful policy replacement sends one event on the same topic with `{"policy_rev":<new revision>,"device_id":<caller device>}`. Each `realtime.send(payload, 'changed', topic, true)` runs in its own exception block when available. Missing Realtime or a failed send leaves the write intact. Clients use these hints to pull items or refresh policy through hello. Polling still works without them.

When `realtime.messages` exists, its SELECT policy permits `authenticated` to read broadcasts only when both the row topic and `realtime.topic()` match the caller's library topic. The `samma_admin`-owned definer helper `samma.active_library()` returns NULL for a non-device, removed device or inactive library. The policy can call it without granting clients usage of schema `samma`. There is no client INSERT policy.

The client retries a conflicting policy change once against the returned revision if the desired value still differs. Missing `policy_rev` disables policy changes only. A purge confirmation names the device and the observed off revision. A newer on policy cancels any outstanding purge work.

The server stores `origin` verbatim. When a dictation tombstone carries `origin.reason: "library_purge"`, receiving clients detach membership and keep the local history row.

## 7. Transcript editions (phase 3, SQLite sync schema v8)

### 7.1 Identity and content

A note's optional scalar `transcript_edition` names its current immutable `transcript_edition` item. For format 1, parse the stored JSON array in segment order, remove `suggestedProfileId`, `personId`, and all profile ID, embedding and `source_file` fields (including nested ones). Preserve segment IDs. A plain-text fallback becomes one segment with a `text` field. Before hashing, repair legacy missing, malformed or duplicate IDs with the same deterministic `withTranscriptSegmentIds` helper used by the editor. This does not rewrite the local recording or its private suggestions. The exact blob bytes are the UTF-8 canonical JSON of this array under §1. With `content_hash = sha256_hex(bytes)`, the item ID is `uuidv5(library_id, note_id + ":" + content_hash)`.

| Field | Format 1 |
|---|---|
| `note_id` | Library note UUID |
| `blob` | `{"$blob": content_hash, "size": byte_length}` even for short transcripts |
| `format_version` | Integer. This build writes 2. Format 1 omits `personId`. Format 2 keeps a UUID `personId` on each segment. |
| `speaker_labels` | Speaker key to last nonempty speaker name in segment order. Individual corrections remain in the segments. |
| `parent_edition` | Previous current edition UUID, or JSON null on first capture |
| `created_by_device` | Creator's enrolled device UUID |

Format 1 omits `personId`. Format 2 keeps a UUID `personId`. Embeddings, local profile ids, and `suggestedProfileId` are still stripped, on format 1 and format 2. A reader that does not implement the snapshot's `format_version` parks the raw item with reason `unsupported_transcript_format` and does not change the note's transcript. Format 2 is what a format-1 reader parks. A higher format is what this build parks.

Person records sync as `person` items. The item id is the person's UUID. Fields are `display_name` and `invite_contacts` (`{email, source}` objects). Local profile ids and embeddings are not fields. A tombstone soft-deletes the person. Forgetting a person also drops `personId` from that device's transcripts and keeps the speaker name text.

Voice samples sync as `voice_sample` items only when library policy `syncVoiceSamples` is exactly `true`. A missing key is off. This is the exception to "a missing key means the category is on" in §7. Samma Cloud (`backend.mode` `cloud`) does not send or apply samples even when the key is true, until samples are end-to-end encrypted. On a library that is not Samma Cloud, a true key is the second-device test path.

Samples are immutable. Two devices' distinct sample ids are the union. A tombstone deletes that sample id and wins over a local copy. A device stores samples from every embedding version and never deletes a version it does not use. Matching uses only the device's `EMBEDDING_VERSION`, so a version bump leaves the person name-only until someone corrects them again. A new positive sample is not pushed until `CORRECTION_UNDO_MS` after `created_at`. If it is retired or undone before that, it never leaves the device. A sample that already reached another device is tombstoned only after `CORRECTION_UNDO_MS` from `retired_at` (when the correction retired it), so undo within that window restores the local sample and the server copy stays. Forgetting a person deletes that person's local samples and attributed note evidence on the forgetting device and on every device that applies the person tombstone, even when `syncVoiceSamples` is off. Those sample tombstones are published at once, and they still go out and are applied after sample sync is turned off, so biometrics that already reached the server are removed. A sample whose person is deleted is not uploaded; a copy that already reached the server is tombstoned instead. Forgetting also redacts embeddings from `sync_history` and stored `sync_ops` for that person's samples.

The first committed create determines provenance when different Macs submit identical content. Writers never patch an edition. Readers park a snapshot if any format 1 field has been revised after creation or its blob, identity or labels fail validation. Reverting to known bytes reuses the existing item. The §5 chunk RPCs, size limits, hash verification and resumable download budget apply unchanged. The edition and note travel through the ordinary item, receipt, inventory and reconcile paths. Because §5 permits individual item rejection, a writer waits for a live edition receipt or snapshot before sending its pointer. Other note fields can commit earlier. A missing edition or blob parks the incoming snapshot in the inbox. The previous transcript stays visible until the complete validated edition and pointer can be applied together on the owning note.

### 7.2 Recording, edits and conflicts

The main process tracks queued, starting, recording and draining sessions by note and session ID. If the recording continues in a rescue copy, ownership follows it. While any such session owns the note, ordinary fields continue syncing both ways and the transcript stays local. An incoming pointer waits in the inbox with its previous visible pointer as the merge base. SQLite records a pending transcript edit independently of acknowledgements of other note fields. Final session cleanup captures the saved segments. A later stop fallback, diarization result or speaker correction goes through the same note write path. Launch recovers pending edits without a live owner. Import and first enrolment capture existing transcripts. An unchanged hash creates nothing.

The pointer uses §6.5 scalar conflict rules. When two Macs branch from the same parent, the committed pointer stays current. Both edition items survive. The losing Mac records the scalar decision. Each Mac can follow the current edition's ancestors to identify a sibling from a different device and show the other creator's device name even after a later correction. A body variant or recovered note gets its own edition identity for the copied content.

### 7.3 Membership and recovery

Edition ownership follows the note's library membership and Private space. A committed note tombstone retires its known editions through ordinary revision-checked deletes, including late arrivals. Waiting for the committed delete preserves undo before the delete freezes. An unsent creation can be cancelled locally. Account detachment removes the local association without publishing a delete. Blob storage retains the existing library-wide deduplication and retention rules.

Exports include the edition items and their referenced blobs, with a readable copy of the current sanitized transcript. Unrelated cached blobs are excluded. Restore into a different library recomputes live edition IDs and translates both note pointers and parent links. A move retaining the library UUID carries these ordinary items and blobs unchanged.

## 8. Chats and messages: the privacy contract (phase 4, schema 11, SQLite sync schema v9)

Chats sync as two entities, `conversation` and `message` (design §6.2, §16). Both are account-scoped like the phase 2 entities: membership requires `row.account_id IS binding.account_id`. On top of that, a conversation must be **eligible**, and eligibility can only be lost, never regained.

**Eligibility (Mac side).** A conversation is eligible while all of these hold:

- `agent_conversations.device_only = 0`. The existing rules set this flag and never clear it (`docs/private-note-conversations.md`): Private note content or Private folder names read by any turn, a source note, container or folder in a Private space, every root conversation that predates privacy tracking, and every conversation first restored from Cloud Backup.
- It is not a container chat (`space_id` and `folder_id` are NULL).
- It is not deleted.
- If it is a fork, its parent is eligible at the time the fork is created. A fork of a device-only conversation is device-only (the existing inheritance rule).

A message is eligible only while its conversation is an eligible member. An existing conversation becomes a member through the explicit import (design §3.3, with counts); new eligible conversations enrol when created. Device-only conversations are never offered for import and never counted as importable.

**What a message carries.** `message` fields: `conversation_id` (the conversation's item id, immutable after create), `role`, `content` (blob when over 64 KB), `metadata`, `turn_id`, `predecessor_id`, `created_at`. `metadata` is rebuilt by an allow-list in main, never copied: it keeps only the keys the chat view reads back, and re-applies the stripping the app does before saving (skill-card drafts as in `withoutSkillCardDrafts`, connector query results as in `isQueryResultData`). Image data never syncs: screenshots, `data:` URLs and base64 image parts are dropped, whatever key holds them. `conversation` fields: `title`, `archived_at`, `source_note_id` (the note's `client_note_id`, an opaque reference that may not resolve on another Mac), `fork_parent_id`, `fork_message_count`, `fork_context`, `created_at`.

**Canonical order.** `turn_id` is the item id of the user message that opened the turn (a user message names itself). `predecessor_id` is the message it followed when it was written (absent for the first). A conversation's order walks the predecessor graph from its roots; messages with the same predecessor are ordered by `(created_at, id)`, compared as strings. Every Mac renders, forks and counts `fork_message_count` in this order, never in local row order.

**Privacy revision and withdrawal.** When a member conversation turns device-only, the Mac in the same SQLite transaction stops journaling it, drops its unsent dirty generations and those of its messages, marks its member forks device-only, and journals one `withdraw` item for the conversation. Content frozen into a request before the revision may still commit; the withdrawal removes it. A new push op:

```
{"id": <conversation id>, "entity": "conversation", "op": "withdraw", "origin": {...}}
```

`withdraw` takes no `expected` revisions and never conflicts. Under the library lock the server tombstones the conversation, every message whose `conversation_id` is it, and, transitively, every conversation whose `fork_parent_id` is a withdrawn conversation together with their messages. Each tombstone is marked withdrawn and gets its own seq; the result is `applied` (or `equivalent` when everything was already withdrawn) and lists the withdrawn ids. A withdraw for an id the server has never seen still records a withdrawn tombstone, so a create frozen earlier can't bring it back. `withdraw` on any entity other than `conversation` is `rejected`, `code: "invalid_op"`.

Pull and inventory report a withdrawn tombstone with `"withdrawn": true` (an additive key). A peer applying one removes its synced copy of the conversation or message. If it holds unacknowledged local changes to that conversation or its messages, it keeps the conversation as a local chat, sets `device_only = 1`, and detaches it from the library instead of deleting it, so nothing typed on that Mac is lost.

**What the server refuses** (outcome `rejected`):

- `conversation_withdrawn`: any create, patch or delete of a withdrawn id, and a message or fork that names a withdrawn conversation. Withdrawn ids are retired for good.
- `conversation_missing`: a message create or patch whose `conversation_id` is not a live conversation in the library, and a conversation create whose `fork_parent_id` is not one. A conversation and its messages may arrive in one batch, conversation first.
- `conversation_immutable`: a patch that changes a message's `conversation_id` or a conversation's `fork_parent_id`.
- `invalid_op` as above.

A user delete of a conversation is an ordinary revision-checked delete; the Mac also journals deletes for the messages it knows, as it does for a folder's children. Peers that receive messages before their conversation park them in `sync_inbox` waiting for it (design §8.6).

**Between windows.** A conversation claimed by a window (`claim-agent-conversation`) for a running turn holds its dirty items unfrozen (`held_reason = "busy"`) until the claim is released, so partial answers never sync. Remote changes to a claimed conversation, including a withdrawal or delete, wait in `sync_inbox` with reason `busy` and apply after release; the owning window then reloads as it does on `agent-conversation-released`. Applying remote chats never starts a turn, a model call or a connector action (design §8.9).

**Upgrades.** The Mac adds `agent_messages.client_message_id`, `turn_client_id` and `predecessor_client_id` in a `user_version` step guarded as `>= 6` (CLAUDE.md, `database.js`), backfilling ids and the chain from current row order. The Mac pushes conversations and messages only when hello reports `schema_version >= 11` (`0011_chats.sql`). Against an older backend it holds chat items (`held_reason = "backend_too_old"`) and pushes nothing for them, so no chat content reaches a server that can't withdraw it; other entities keep syncing.

## 9. Moves (schema 12, SQLite sync schema v10)

Design §3.10 and §12.2. A move copies one library, exactly, from a **source** instance to a **destination** instance, keeping `library_id`, every item id, `seq`, `lifecycle_rev`, `field_revs`, `fields`, `origin`, tombstones and unknown entities, the `changes` chain, `chain_head`, writer receipts and every blob. Because sequences, revisions and the chain are unchanged, every Mac's cursor, chain checkpoints, shadows, writer id and frozen request stay valid on the destination. The migration is one file, `NNNN_moves.sql` (numbered after the last migration on `main` when it merges). Everything below is additive: no existing request, reply or status changes meaning.

**Table.** `samma.moves(library_id uuid, move_id uuid, role text check in ('source','target'), state text, cutoff_seq bigint, source_epoch int, target jsonb, digest text, invites jsonb, started_at, finished_at, primary key(library_id, move_id, role))`. Source states: `frozen` → `moved`, or `frozen` → `aborted`. Target states: `importing` → `activated`, or `importing` → `cancelled`. Every transition is recorded; none goes backwards.

**Who may call.** Every move function calls `samma.caller()`. On a `cloud` instance the caller must also be the library's owner email session (as for erase). A paired anonymous device gets `samma:not_owner`, which both transports reject with `error.code === "not_owner"`. On an `own` instance any active device may call. Functions return `{"status":"ok",...}` or `{"status":"<code>"}`. Re-running a step with the same `move_id` is safe after a lost reply. Invite retries replace outstanding codes as described below.

**Source functions.**
- `samma_move_freeze(p_epoch int, p_move_id uuid, p_target jsonb) → {status, epoch, cutoff_seq, chain_head}`. Under the library row lock: bump `epoch`, set `state='frozen'`, record `cutoff_seq = last_seq`, `source_epoch` = the new epoch and `target` (`{mode, instance_id, url}` of the destination, no secrets). From then on `samma_push` and `samma_put_blob_chunks` return the existing `moved_or_frozen`. Codes: `stale_epoch`, `move_conflict` (another move is frozen), `not_active`.
- `samma_move_export(p_epoch int, p_move_id uuid, p_after_seq bigint, p_limit int default 500) → {status, items:[{id, entity, seq, lifecycle_rev, deleted_at, fields, field_revs, origin, created_at}], changes:[{seq, item_id, chain}], next_after_seq|null}`. Pages items and changes with `seq <= cutoff_seq` in `seq` order (items by their current `seq`, changes by theirs). Values are returned exactly as stored, including `{"$blob"...}` references.
- `samma_move_receipts(p_epoch int, p_move_id uuid) → {status, receipts:[{writer_id, last_batch_no, request_hash, outcome}]}`.
- `samma_move_blobs(p_epoch int, p_move_id uuid, p_after_hash text default null, p_limit int default 500) → {status, blobs:[{hash, size, chunk_count}], next_after_hash|null}`. Every complete blob of the library, referenced or not. Chunks are read with the existing `samma_get_blob`.
- `samma_move_digest(p_epoch int, p_move_id uuid) → {status, digest, cutoff_seq, items, blobs, policy, policy_rev}`. See **Digest**. `policy` and `policy_rev` are the frozen library's, for activation.
- `samma_move_finish(p_epoch int, p_move_id uuid, p_moved_to jsonb) → {status}`. Only from source `frozen`. Sets `state='moved'` and `moved_to = p_moved_to` (shape below). A malformed redirect or a destination that differs from the recorded freeze target returns `invalid_request` and leaves the source frozen. After success, hello and blocked writes return the redirect with only the caller's invite. Codes include `not_frozen` and `invalid_request`.
- `samma_move_abort(p_epoch int, p_move_id uuid) → {status, epoch}`. Only from source `frozen`: bump the epoch again and set `state='active'`. The Mac calls it only after the destination answered `samma_move_cancel` with `ok` or proved it never saw the move (see Recovery). Codes: `not_frozen`.
- `samma_move_purge(p_move_id uuid, p_confirm boolean) → {status}`. Only when the library is `moved` by this move: deletes its items, changes, blobs, chunks, receipts and outstanding invites, keeps the library row (state `moved`, `moved_to`) and the device rows, so other Macs can still learn where it went. Codes: `not_moved`, `confirmation_required` when `p_confirm` is not true.

**Destination functions.**
- `samma_move_adopt(p_move_id uuid, p_library_id uuid, p_source jsonb) → {status, library_id, device_id, epoch}`. Makes the caller's library the target of this move under `p_library_id`. Allowed only when the caller's library is empty (no items, blobs or receipts, `last_seq = 0`) and is either already `p_library_id` or can be re-keyed to it (no row with that id exists on this instance, or one exists only as this move's `cancelled` target). Re-keying moves the caller's device rows (and, on cloud, `owner_user_id`) to the new id and removes the empty old row, in one transaction. Sets `state='frozen'` (so ordinary pushes are refused) and records a target row `importing`. Codes: `not_empty`, `library_exists`.
- `samma_move_import(p_move_id uuid, p_items jsonb, p_changes jsonb) → {status}`. Only while target `importing`. Inserts items and changes verbatim (`on conflict do nothing` when the stored row is identical; a differing row is `mismatch`, which stops the move). Max 500 items or 4 MB per call. Codes: `not_importing`, `mismatch`, `too_large`.
- `samma_move_import_receipts(p_move_id uuid, p_receipts jsonb) → {status}` and `samma_move_put_blob_chunks(p_move_id uuid, p_hash text, p_size bigint, p_chunk_count int, p_chunks jsonb) → {status}`: same rules as `samma_put_blob_chunks`, but only while target `importing`. Cloud quotas and the request budget apply to all import calls.
- `samma_move_digest_target(p_move_id uuid) → {status, digest, cutoff_seq, items, blobs}`.
- `samma_move_create_invites(p_move_id uuid, p_device_ids uuid[]) → {status, invites:{"<source device_id>": "<code>"}}`. Only while `importing`, idempotent per device. One-time invites valid **30 days**, outside the 5-live-invite limit. Codes are returned once. The target stores only their SHA-256 (as for pairing). To recover a lost reply, a retry replaces each requested unredeemed code, keeping the original expiry and one valid invite per device. The mover saves the latest reply encrypted before activation. The auth hook and `samma_redeem_invite` accept them like pairing invites.
- `samma_move_activate(p_move_id uuid, p_source_digest text, p_cutoff_seq bigint, p_chain_head text, p_epoch int, p_policy jsonb default null, p_policy_rev bigint default null) → {status, epoch}`. Recomputes the target digest; if it equals `p_source_digest`, sets `last_seq = p_cutoff_seq`, `chain_head = p_chain_head`, `epoch = p_epoch` (the source's frozen epoch), `policy = p_policy` and `policy_rev = p_policy_rev` (the source's, from its digest reply; the Mac always sends them, so every device keeps its stored revision), `state='active'`, target `activated`. A malformed policy (not an object of booleans, or no revision) is `digest_mismatch`. Otherwise `digest_mismatch` and nothing changes. Codes: `digest_mismatch`, `not_importing`.
- `samma_move_cancel(p_move_id uuid) → {status}`. Only from target `importing`: target `cancelled`, purge imported content, keep the library empty and `frozen` until it is re-adopted or abandoned. Retrying adoption with the original id replays its reply and leaves cancellation terminal, since the source may already be writable. A new import uses a fresh move id. Re-keying never merges memberships across libraries. From `activated` it returns `already_activated` and changes nothing.
- `samma_move_status(p_move_id uuid) → {status, role, state}` on either side (`not_found` when this instance never saw the move). On the target it also returns `pending_device_ids`, an array of source device UUIDs whose invites are unredeemed, including expired ones. Only the target can observe redemption.

**Digest.** `sha256_hex` over the concatenation, in `id` order, of one line per item with `seq <= cutoff_seq`: `id ':' entity ':' seq ':' lifecycle_rev ':' (deleted_at is not null) ':' field_revs::text ':' content_hash ':' withdrawn '\n'` (`content_hash` as in §3; `withdrawn` is §8's privacy tombstone flag, `true` or `false`, which export and import carry with the row), then `'chain:' chain_head '\n'` (the chain at the cutoff), then one line per complete blob in `hash` order: `'blob:' hash ':' size '\n'`. Both sides compute it with the same SQL function, `samma.move_digest(library_id, cutoff_seq)`. `items` and `blobs` are the counts.

**`moved_to`.** `{"move_id", "mode": "own"|"cloud", "instance_id", "url", "publishable_key", "region"|null, "library_name"|null, "invites": {"<device_id>": "<code>"}, "invites_expire_at"}`. It never contains a management token or session. A device reads only its own invite, in hello, push, blob upload and `samma_set_policy` replies alike.

**Mac side: the moving Mac.** A resumable state machine in `src/helpers/sync/move.js`, persisted in local table `sync_moves(move_id, direction, state, target json, step json, cutoff_seq, digest, error, started_at, updated_at)` (the destination session's secrets live in the existing secret store, never in that table). States: `preparing` (destination set up and verified empty, or holding this move), `frozen`, `copying`, `verifying`, `activated`, `finished`, `switched`, or `aborted`/`failed`. The Mac pushes everything it can before freezing. It copies with export → import, receipts, then every blob, compares `samma_move_digest` with `samma_move_digest_target`, creates and saves invites for every other active source device while still importing, activates, then finishes the source with `moved_to`. Finally it switches its own binding (below) and syncs. **Recovery**: before activation, a failure or a crash resumes from the recorded step. Undoing a move calls `samma_move_cancel` on the destination first, then `samma_move_abort` on the source; if the destination is unreachable the move stays frozen and resumable, never aborted. After activation the move only goes forward (finish, then switch). Deleting the source copy is a separate, later action (`samma_move_purge`), offered only after `finished`, naming the devices that haven't switched yet (source devices whose invites are unredeemed).

**Mac side: every other Mac.** When hello returns `state:"moved"`, the engine stops writing (as for `moved_or_frozen`) and reports state `moved`. The service then signs up anonymously on `moved_to.url` with its own invite, redeems it, and **switches the binding**: same `library_id`, cursor, chain, shadows, dirty set, writer id and frozen request; new `instance_id`, `device_id`, `backend` (`url`, `publishable_key`, `mode`, region, name) and session. The next hello on the destination reports the new epoch, and the existing `stale_epoch` path verifies the chain and replays the queued request there; receipts were copied, so an ambiguous earlier batch returns its stored outcome. With no invite for this device, or an expired or spent one, the state becomes `move_repair_needed` and the user re-pairs (§3.4) with nothing local discarded. Moves are generic over entity kinds and blobs; a later feature whose data lives outside `items` and `blobs` (for example Storage files) must add its own copy and digest step to the move. Attachments do this through the payload registry (§10.6).

**Status and IPC.** `service.status().move` is `null` or `{ id, role: "mover"|"follower", state, direction: "to_cloud"|"to_own", target: { mode, region, libraryName }, progress: { copied, total }, verified: boolean, pendingDevices: [{ id, name }], error: code|null, canCancel, canDeleteSource }`. IPC (`ipc.js`, `preload.js`): `sync-move-start(target)` with `target = { mode: "cloud" } | { mode: "own", region }`, `sync-move-answer(question, answer)` (destination setup questions, as `sync-answer-setup`), `sync-move-resume()`, `sync-move-cancel()`, `sync-move-delete-source(confirm)`, `sync-move-dismiss()`. Destination setup reuses the existing own-Supabase and Cloud setup flows with the move's `library_id`. Error codes added to the IPC allow list: `move_in_progress`, `move_target_not_empty`, `move_digest_mismatch`, `move_conflict`, `move_not_owner`, `move_repair_needed`, `move_unreachable`.

## 10. Attachments in Storage (schema 13, SQLite sync schema v11)

Additive extension for design §11.2 and §16 phase 4. The Mac enables attachment transfers at [`ATTACHMENTS_SCHEMA_VERSION`](../../src/helpers/sync/attachments.js). This is the version of the [`*_attachments.sql` migration](../../resources/sync/migrations) after moves (§9). It publishes the next version in the locked migration ledger. Local sync schema 11 adds both ledgers and their journal triggers in the sync upgrade transaction. SQLite `user_version` stays at 8.

### 10.1 What syncs where

- **Manifest as items.** Each attachment a note references is an ordinary item with `entity = 'attachment'`, pushed and pulled like any other: `fields = { note: <note item id>, ref: <reference as written in the note body, e.g. "tutorial-<uuid>-assets/shot-0001.png">, hash: <sha256 hex of the file>, size: <bytes>, mime: "image/png", origin_device: <device_id that added it> }`. The item id is UUIDv5 of `note item id + ":" + ref` in the namespace of `ids.js`, so the Mac that publishes a note and any later Mac agree. Deleting the note or dropping the reference deletes the item (an ordinary tombstone).
- **Bytes in Storage.** One private bucket, `samma-attachments`, created by the migration (`public = false`, `file_size_limit = 50 MiB`, `allowed_mime_types = {image/png,image/jpeg,image/gif,image/webp}`). Object name: `<library_id>/<hash>`. Content-addressed and write-once: no upsert, no update.
- **Server ledger.** `samma.attachments(library_id, hash, size bigint, mime text, state text check in ('reserved','stored'), reserved_by uuid, reserved_at, stored_at, unreferenced_since timestamptz null, pk (library_id, hash))`, RLS forced and fenced like every other `samma` table.

The ledger also records `purge_moved boolean default false` for §10.6. Reservations belong to the library. `reserved_by` records the originating device, so another enrolled device can finish an interrupted upload even after that device is removed.

The [Supabase Free plan](https://supabase.com/pricing) includes 1 GB of file storage, 5 GB of egress and 5 GB of cached egress. These are shared allowances. The [project-wide upload limit](https://supabase.com/docs/guides/storage/uploads/file-limits) can be lower than the bucket limit and tops out at 50 MB on Free. A reservation checks the ledger quota only. It cannot guarantee provider capacity.

### 10.2 Functions

All follow §1 and §2 (caller, epoch, `moved_or_frozen` for writes, Cloud rate limit and quota where §Cloud applies).

- `samma_attachment_reserve(p_epoch, p_hash, p_size, p_mime) → {"status":"ok","state":"reserved"|"stored"}`. Idempotent. Refuses `invalid_request` (bad hash, size ≤ 0 or > 50 MiB, mime outside the bucket list) and `library_full`: on Cloud, reserved and stored attachment bytes count toward a separate `instance.attachment_byte_limit` (default 64 MiB per library; the Free plan's whole project has 1 GB of Storage and 5 GB egress). A reservation is what lets the device upload (§10.3).
- `samma_attachment_stored(p_epoch, p_hash) → {"status":"ok","state":"stored"}` or `{"status":"not_found"}`. Marks the row `stored` only when `storage.objects` holds `<library_id>/<hash>` in the bucket with `metadata->>'size'` equal to the reserved size. The server never reads the bytes; every reader verifies the SHA-256 on download.
- `samma_attachment_inventory(p_epoch, p_after_hash text default null, p_limit int default 1000) → {"status":"ok","items":[{"hash","size","mime","state"}],"next_after_hash"}` — keyset over the library's ledger.
- `samma_attachment_gc(p_epoch, p_grace_seconds int default 604800) → {"status":"ok","deletable":[hash…]}`. Under the library lock: sets `unreferenced_since = now()` on rows no live `attachment` item references (clears it on rows referenced again), and returns rows unreferenced for longer than the grace period (minimum 7 days, server-enforced) plus `reserved` rows older than 7 days. Never returns a hash a live item references.
- `samma_attachment_forget(p_epoch, p_hash) → {"status":"ok"}` deletes the ledger row after the client deleted the object, only if it's still GC-eligible and the object is gone.
- Push: an `attachment` item whose `fields.hash` has no `stored` ledger row is `rejected` with `code = "attachment_missing"`, as blobs are (§11.1). The Mac uploads first.

#### Write and retry rules

- The six attachment calls (including §10.6) require a live, unexpired Auth session matching the device. Inventory stays readable across moves. Reserve and stored accept the importing destination in §10.6. Each permitted write RPC shares Cloud's UTC-minute budget with push and chunk uploads. Storage requests and TUS chunks have their own provider limits.
- Reserve rejects a different size or MIME for an existing hash as `invalid_request`. Matching retries consume no extra bytes. If GC removed an object but stopped before forget, reserve returns the missing file to `reserved` so a device can upload it again. Stored returns `not_found` for missing or mismatched object metadata.
- Push checks the merged fields for a live attachment under the library lock. It checks that the stored object still exists at the reserved size, and immediately clears the grace clock on a new reference. Tombstones need no object. A frozen move import may copy manifests before copying and verifying the bytes.
- GC returns `{"status":"ok","deletable":[]}` outside an active, non-importing library. Storage delete and forget recheck eligibility at the seven-day floor, including live references, under the same library lock. Forget is idempotent for an absent row and object. It returns `invalid_request` if bytes remain or the row is ineligible. Moved-source purge is a separate explicit step (§10.6), returning `not_moved` on any other state.

### 10.3 Storage policies

Policies on `storage.objects` for `authenticated`, bucket `samma-attachments` only, each calling one `samma_admin`-owned definer function `samma.attachment_access(p_name text, p_op text) → bool` that never raises:

- the caller resolves as in §2 (live device, live session, library not erased);
- the first path segment is the caller's `library_id` and the second is a 64-hex hash;
- `select`: always (the device's own library);
- `insert`: library `active`, a ledger row for the hash is `reserved` (not `stored`);
- `update`: never;
- `delete`: the row is GC-eligible as defined by `samma_attachment_gc`.

A removed device, a revoked session or another library's device gets nothing. Moves copy objects through the same API with the destination device's own session.

The exceptions for an importing destination and explicit moved-source purge are in §10.6. The path has **exactly** two segments. A Storage permission probe may omit the file size. When available, the insert policy passes `insert:<metadata.size>` to the same helper and requires a match. Stored independently checks the final size. The policies grant no update operation. As with `samma.active_library()` in §7, PostgreSQL needs `EXECUTE` for `authenticated` on `samma.attachment_access(text,text)` to evaluate the policies. Schema usage stays revoked. Setup requires exactly the three installed policies on this dedicated project's `storage.objects`, RLS enabled, and a private, unversioned bucket with the specified limits.

**Device removal.** Session revocation and the device check take effect even when the device uploaded shared files. An anonymous Auth user that [still owns Storage objects](https://supabase.com/docs/guides/auth/managing-user-data#deleting-users) is retained without that session. Removing a device leaves the library's images available to its other devices.

**Cloud erase.** The owner RPC `samma_erase_library` also returns `library_id` and purges the attachment ledger in the erase transaction. The erased marker immediately denies device access. Then `samma-cloud-delete` uses the service role to list and [remove objects through the Storage API](https://supabase.com/docs/guides/storage/management/delete-objects) under only the returned `<library_id>/` prefix. It repeats from page zero until empty, before optional Auth account deletion. A failed Storage step returns HTTP 502 (`storage_delete_pending` for a refused or incomplete cleanup). Retry with the same owner session before enrolling a fresh library. SQL alone never deletes Storage metadata.

### 10.4 Transfers

- **Upload**: TUS resumable upload at `/storage/v1/upload/resumable` (6 MiB chunks, `x-upsert: false`), with the upload URL stored locally so an interrupted upload resumes after a restart; then `samma_attachment_stored`. A 409 (already exists) counts as uploaded and is confirmed by `samma_attachment_stored`.
- **Download**: `GET /storage/v1/object/authenticated/samma-attachments/<library_id>/<hash>` on demand (when a note shows the image) and in a background loop bounded in bytes; the file is kept only if its SHA-256 and size match.
- **Quota and errors**: `library_full`, Storage 413 and 429 are held and reported in Settings → Sync, never retried in a loop.
- **Recovery.** The Mac checkpoints the upload URL and acknowledged offset in SQLite. After interruption it uses the offset from TUS HEAD, restarts an expired upload, and confirms the object before sending its manifest. A push rejection of `attachment_missing` invalidates the cached confirmation and allows one re-upload per dirty generation. An ambiguous push replays its original bytes first.
- **Collection.** The service schedules GC separately from push and only for an active library. The client excludes local manifests, live shadows, parked snapshots and unsent or unacknowledged changes before Storage deletion. It forgets an eligible ledger row only after Storage reports success or absence. Moved-library purge is a separate, explicit operation.

### 10.5 Mac side

- SQLite `sync_attachments(hash pk, size, mime, local_path, state check in ('local','uploading','stored','missing','downloaded'), upload_url, upload_offset, error, updated_at)`; downloaded files live under `userData/sync-attachments/<library_id>/<hash>` (mode 0600, written to a temp file and renamed).
- The local manifest is `sync_note_attachments(note_id, ref, hash, size, mime, origin_device, item_id)`, keyed by `(note_id, ref)`. Both `note_id` and the `noteId` returned by `attachmentStatus` are the note item UUID. The first item ID is `uuidv5(library_id, note_id + ":" + ref)`. Reintroducing a ref after its delete was frozen or acknowledged uses `uuidv5(library_id, "reentry:" + prior_item_id)` because a tombstone is permanent.
- Tutorial notes create `attachment` items for each package image their body references when the note syncs; `tutorial-read-image` falls back to the attachment cache, downloading on demand, when the package isn't on this Mac.
- **Generic payload interface** (shared with moves and export): `src/helpers/sync/payloads.js` exports a registry of payload kinds, each `{ kind, list({ transport, epoch }) → async iterable of { key, size, hash }, read({ transport, epoch, key }) → Buffer, write({ transport, epoch, entry, bytes }), local({ db, key }) → Buffer|null }`. Kinds are `blob` (§11.1) and `attachment`. Moves copy every kind; export writes every kind's inventory and the bytes this Mac has; restore re-uploads them.
- The iterable registry is exported as `payloads` and `registry`. Each kind exposes `movable` and `digest({ transport, epoch })`. The digest result is `{ digest, count, allStored }`. The exported `payloadDigest(entries)` computes the same result from a materialized list. It hashes canonical JSON of the `[key, size, hash]` tuples sorted by key. Attachment listing includes `mime` and `state`. A matching digest alone cannot certify a destination with outstanding reservations. Blob listing follows referenced fields and the mover handles blobs within its own server digest.
- Version 1 exports include `attachments.json` and `blobs.json` plus available files under `attachments/<hash>` and `blobs/<hash>`. Preview counts missing attachment files. Restore queues available bytes for upload before item push. An absent file holds its manifest independently of the note text. A deleted attachment with no file retains a local tombstone because the server requires a stored object for any live placeholder. Earlier version 1 exports without a blob index remain readable.
- **Honest UI**: the safety view counts attachments whose bytes aren't in Storage yet: "Text synced · 3 images only on MacBook Pro" (the `origin_device` name), and on another Mac "3 images not downloaded yet" only when a download failed.

### 10.6 Moves (agreed with the moves session)

- Attachment writes (`samma_attachment_reserve`, `_stored`, Storage insert) are allowed when the library is `active`, or `frozen` with a `samma.moves` row `role = 'target'`, `state = 'importing'`, decided in one helper `samma.attachment_writable(library_id)`. Reads (`_inventory`, Storage select) stay open while `frozen` or `moved`.
- GC returns nothing and Storage delete is refused unless the library is `active` and not an importing move target.
- `payloads.js`: `blob` is `movable: false` (the mover copies blobs through its own move RPCs); `attachment` is `movable: true`. Its `write` is reserve → upload → stored on the destination device's session, never the push path. Its digest covers `(key, size, hash)` ordered by key, and the kind reports whether every entry is `stored`, which verify requires before `samma_move_activate`.
- Deleting the old copy: `samma_attachment_purge_moved(p_epoch) → {"status":"ok","deletable":[hash…]}` for a `moved` library makes every object deletable by its device; the client helper `purgeMovedAttachments({ transport, epoch })` in `src/helpers/sync/attachments.js` deletes them, then calls `samma_attachment_forget`. It is resumable and independent of `samma_move_purge`.
