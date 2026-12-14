# Samma Sync: multi-device sync on Supabase

Status: **draft v2, revised after an independent review** (`docs/plans/supabase-sync-review-astra.md`; §20 maps each finding to its fix). Baseline: `feat/nano-local-deepgram-byok` at `80b8fe6f3`.

Samma keeps each person's library in SQLite on each of their Macs. This document designs the sync layer that keeps those Macs in step through a Supabase backend. There are two ways to get a backend:

- **Samma Cloud.** Corvo Labs hosts the backend for free. The user signs in with an email code. Corvo Labs stores the data and uses it only to run sync.
- **Your own Supabase.** Samma creates and configures a free project in the user's own Supabase account. All the user does is approve Samma once in the browser, or paste an access token. Corvo Labs never stores or sees the data.

Both ways share one schema, one set of database functions and one sync engine. Only setup differs.

Every piece of Supabase behaviour this design relies on was checked on 2026-12-10 against the Management API spec, Supabase's documentation and the Supabase Auth source code (§18). §18 also lists what is still unconfirmed, with the fallback for each.

---

## 1. Goals and non-goals

### Goals

1. **Every Mac shows the same library.** Notes and folders sync first. Dictation history, dictionary, snippets and templates come next, then meeting transcripts, chats and attachments (§16).
2. **Local first.** SQLite stays the source of truth for the UI, and nothing waits on the network. Edits made offline sync when the network comes back.
3. **No acknowledged edit is ever lost.** When two Macs edit the same thing, the edits either merge or both survive as named versions. A delete can't silently destroy an edit made on another Mac. Neither a retry nor a late reply can erase newer typing.
4. **Setting up your own backend takes one approval and no knowledge of Supabase.** Samma makes every decision it can on the user's behalf. Two facts the user should know are shown, not asked: where the data will live, and that it's free.
5. **Every Mac is its own revocable device.** Removing a Mac cuts it off at once, and it can't let itself back in.
6. **Moving a library between backends is a verified transfer.** Exactly one backend accepts writes at any moment.
7. **The backend can't be misconfigured into a leak.** Postgres enforces every protection itself, and the app checks them from outside the database.
8. **The user can always see what's safe.** That means how much of the library another Mac could recover right now, what is still waiting to sync, and what exists on only one Mac.

### Not in v1

| Deferred | Why it's safe to defer |
|---|---|
| Live co-editing of one note on two Macs | One person rarely edits the same paragraph on two Macs at once. Conservative merges with named versions cover it (§9). If measurements show otherwise, the planned upgrade is Yjs (§9.6). |
| Sharing and teamspaces | Each library belongs to one person. |
| End-to-end encryption | It needs a versioned envelope, key distribution, rotation and recovery. The format reserves room for it (§15.6), and the feature comes later. |
| Speaker voice profiles and embeddings | These are biometric. Names and `personId` travel with the library. Voice samples stay on each Mac unless `syncVoiceSamples` is exactly true, and they stay off Samma Cloud until end-to-end encryption. |
| Per-Mac category filters, synced app preferences | A per-Mac filter would break what a single cursor guarantees, so categories apply to the whole library (§11.3). Preferences will sync later as named, typed settings. |
| Installing into an existing Supabase project; a manual setup path for consumers | Both would inherit another project's auth settings, policies and quota. Self-hosted Supabase gets a separate operator guide later. |

---

## 2. Principles

Each principle comes from a specific failure, either in OpenWhispr's history or in the review of v1 of this design.

1. **Libraries have permanent identities.** A library isn't a Supabase login. Each library has a `library_id` that survives moves between backends, and logins and Macs are bound to it.
2. **Ids are made on the Mac.** Each is either random or derived from the library id and a natural key. The server never invents one.
3. **Each library has one ordered history.** A per-library sequence number, handed out under a lock, orders every change. Sync logic never uses timestamps.
4. **A change is an immutable, numbered operation.** Both sides freeze and remember what was sent, so a retry is exact and a late reply retires only what it acknowledges.
5. **Every write states what it saw.** A patch carries the revision of every field it touches, and the server applies it only if those revisions still hold.
6. **Conflicts produce named versions that are the same on every Mac.** The committed version stays primary everywhere, and the other becomes a visible variant with a stable id.
7. **Local housekeeping is not a user edit.** Retention, seeding, migrations and incoming sync never become outgoing changes.
8. **Applying remote data never starts work.** A meeting note that arrives by sync doesn't make the second Mac run an AI summary.
9. **Large content travels separately.** Large bodies, transcripts and attachments are stored by their hash and fetched on their own, so no page is ever too big to deliver.
10. **The UI tells the truth about safety.** It says what another Mac could recover, not just "synced".

---

## 3. The user's experience

### 3.1 Where sync lives

- **Settings → Sync** shows the sync status, the library and where it lives, the devices, what syncs, recovery, moving the library, and turning sync off. It reuses the unused `account` section id in `settingsNav.ts`, renamed.
- **The sidebar status dot** shows nothing when everything is safe, a spinner while syncing, grey when offline and amber when the user needs to act. Hovering it shows a line such as "All 1,286 items are on your other Macs" or "Offline — 3 changes waiting".
- **Onboarding** adds one optional step after setup, "Use Samma on more than one Mac?". **Not now** is as prominent as the other choices, because Samma works fully offline.

### 3.2 Choosing a backend

> **Samma Cloud** — *Easiest.* Sign in with your email. Free. Corvo Labs stores your library and does nothing with it except sync it between your Macs. [Continue with Samma Cloud]
>
> **Your own Supabase** — *Most private.* Samma creates a free project in your Supabase account and sets it up for you. Corvo Labs never stores or sees your library. [Set up my own]
>
> You can move between these later. Samma checks the move before switching.

A "Who can see my library?" link opens the table in §15.1, in plain words.

### 3.3 Your own Supabase: first Mac

**Screen 1** appears before anything leaves the Mac:

> **Set up your own Supabase**
> Samma will create a free project called **Samma** in your Supabase account, install its database, and connect this Mac.
> Your library will be stored by Supabase in your account. Anyone with admin access to that Supabase organization could see it. Corvo Labs can't.
> [Continue in browser] · Use an access token instead
> *When you approve in the browser, Supabase's permission passes through Corvo Labs' server for a moment and isn't kept. [Why?]*

**Before the browser opens**, both Continue in browser and What will Supabase ask? open a permission preview. It explains project discovery, scope, cost, key masking, revocation and the access-token alternative. Back returns to Screen 1. Only Continue to Supabase starts authorization.

**The browser** shows Supabase's own page. A user without a Supabase account creates one there, in one click with GitHub. Supabase asks which organization to connect (most people have only one), and the user clicks **Authorize**. Samma then comes back to the front on its own.

**Screen 2** is a single confirmation, and for most people it's the only decision:

> **Create your Samma library?**
> In **Example Org** (Free plan) · **US East** (closest to you) · **$0**
> This Mac's library: **860 notes, 42 folders, 3,104 dictations**
> Dictation history: **will sync** · [Don't sync dictation history]
> [Create my library]

- Samma reads the organization's plan before showing this screen, and only creates projects in a **Free** organization. For a paid organization it says instead: "This organization is on a paid plan, so a new project would cost money. [Use my personal organization] [Use Samma Cloud instead]".
- Supabase allows each person two active free projects; paused projects don't count. If the Free organization already has two, the screen says: "Your free Supabase plan already has two active projects. Pause one in Supabase [Open my projects], or use Samma Cloud." Samma never installs into an existing project.
- If this account already has a Samma library, the screen instead reads **"Connect to your library · 860 notes · last used today from MacBook Pro"** (§3.4).

**Screen 3** is the checklist, and each line ticks as it finishes. The user can close the window at any point: setup continues in the background and resumes after a quit.

```
✓ Approved
✓ Created project "Samma" in US East
◌ Starting it — Supabase usually takes 1–2 minutes
  Installing Samma's database
  Locking it so only your Macs can use it
  Connecting this Mac
  Uploading your library      312 of 4,006
```

"Project ready" and "Upload complete" are separate milestones, and the library stays usable on this Mac throughout.

**Screen 4**:

> **Your library is in your own Supabase.**
> To add another Mac: on that Mac, install Samma, open Settings → Sync, and choose **Add this Mac to my library**. [Show me how]
> **Keep this Mac able to look after your project?** It can wake the project if Supabase pauses it and update it when Samma needs a newer database. [Yes (recommended)] [No, I'll do it when asked]

§10.3 covers what happens without that permission. §15 covers what it allows and what the risk is.

### 3.4 Your own Supabase: adding another Mac

The new Mac has two ways to join, both under **Settings → Sync → Add this Mac to my library**.

**Pairing** is recommended and needs no Supabase sign-in:
1. On a Mac already in the library, open **Settings → Sync → Add another Mac**. It shows a pairing link, valid for 10 minutes, with **Copy**, **AirDrop** and **Send in Messages to myself**. With Universal Clipboard, a link copied on one Mac can be pasted on the other.
2. On the new Mac, paste the link into the field. Clicking the link also works, because `samma://pair#…` opens Samma directly.
3. The new Mac shows **"Join your library? · 860 notes · in your Supabase (US East)"**. If it has notes of its own, it adds **"This Mac has 12 notes that aren't in the library. [Add them] [Keep them on this Mac only]"**. Joining takes one click.

**Approval** is for when the first Mac was lost or reinstalled, or no other Mac is at hand. It uses the same **Continue in browser** or access-token flow as §3.3. Samma finds the library and offers **Connect to your library**.

### 3.5 Your own Supabase: access token

This path is for people who don't want to authorize a third-party app, and it's the fallback when the browser flow fails. Nothing passes through Corvo Labs.

1. [Open Supabase] opens the access-tokens page with the instruction: "Click **Generate new token**, name it Samma, and copy it."
2. The screen has one field. Pasting the token leads to the same confirmation as §3.3 Screen 2.
3. Supabase lets a token be limited to some permissions. If the token can't do a step, the screen names the missing permission and keeps the progress made so far.
4. Samma doesn't keep the token afterwards, unless the user chose "Keep this Mac able to look after your project" (§3.3). The screen says: "Samma has forgotten this token. To revoke it fully, delete it in Supabase. [Open tokens page]"

### 3.6 Samma Cloud

1. "Enter your email." → "We sent a 6-digit code." The code field accepts paste.
2. One consent screen (§15.4), with **Agree and continue**.
3. The same confirmation as §3.3 Screen 2, without the organization and cost: the library counts and the dictation-history line.
4. The upload checklist. On Mac, consent is recorded locally before enrollment or import, including anonymous signup and redemption for a paired Mac. Pairing previews identify the destination and warn about externally opened links. Deletion uses the Cloud function, which calls the erase RPC and optionally removes the email account.

To add another Mac, sign in with the same email, or pair as in §3.4.

If new sign-ups are paused (§13), the screen says: "Samma Cloud isn't taking new sign-ups right now. You can still use your own Supabase."

### 3.7 Everyday use

Sync stays out of sight unless something needs the user. **Settings → Sync** shows:

- **Safety**, first and largest: "**1,284 of 1,286** items are on your other Macs. Last checked 2 minutes ago." Below it is anything not yet safe, each item with an action: "2 items haven't synced: *Q3 planning* (waiting for network) · *Big transcript* (too large — [Details])". Until attachments sync (§16, phase 4), tutorial notes show "Text synced · 3 images only on this Mac".
- **Library**: its name and where it lives, either "Samma Cloud, US East" or "Your Supabase · Samma · US East" with a dashboard link.
- **Storage**: for an own Free project, "18 MB of 500 MB", with a warning at 70%.
- **Devices**: each Mac's name, app version and last contact. **Remove** cuts that Mac off immediately (§7.2).
- **What syncs**: switches that apply to the whole library (§11.3).
- **Export library**: a complete, versioned local export with a restore preview (§12.4).
- **Move library**, **Turn off sync on this Mac** and **Delete library**.
- **Advanced**: Copy diagnostics, Repair sync, the project ref, and "Stop looking after the project from this Mac".

### 3.8 Dictation history syncs by default and is easy to turn off

The owner decided that dictation history syncs by default. Each of three ways to turn it off takes one click:
1. The line on the first-sync confirmation (§3.3 Screen 2).
2. Its own switch at the top of **What syncs**.
3. **Don't sync history** in the History page's menu.

Turning it off applies to the whole library, so every Mac stops uploading it. It asks one question: "Also delete the dictation history already in your library? [Delete it from the library] [Keep it there]". The history on each Mac stays either way.

### 3.9 When two Macs disagree

Most concurrent edits merge without the user noticing (§9). When two Macs changed the same part of the same note before either synced:

- **The version the library committed first stays the note** on every Mac.
- **The other version is saved beside it** in the same folder on every Mac, as "Q3 planning — version from MacBook Air, Dec 10 3:41 PM".
- The note shows: "Another version of this note was saved from MacBook Air. [Compare] [Use that version] [Dismiss]". Compare shows a side-by-side diff. Each choice is itself a normal edit, so it syncs and can be undone.

A note deleted on one Mac and edited on another stays deleted. The edit is saved as "Recovered: Q3 planning (edited on MacBook Air after it was deleted)".

### 3.10 Moving a library

**Settings → Sync → Move library** moves the library to Samma Cloud or to the user's own Supabase:

1. Set up the destination as in §3.3 or §3.6. It must be empty, or hold a move already in progress.
2. "Moving 4,006 items… other Macs can keep working; their changes will follow." The source is frozen at a cutoff, the destination gets an exact copy, and the copy is verified item by item (§12.2).
3. "Moved and verified." Each other Mac switches the next time it makes contact, and brings along any changes made in the meantime.
4. Deleting the old copy ("Delete your library from Samma Cloud?") is offered separately, only after verification. The offer names the Macs that haven't switched yet.

### 3.11 Losing every Mac

On a new Mac, choose **Add this Mac to my library**, then approve in the browser (own Supabase) or sign in with email (Samma Cloud). Everything downloads.

The own project itself can be lost too: deleted, or paused for more than a year. In that case, a local **Export library** file restores it into a new library (§12.4). For a library in the user's own Supabase, Settings shows a one-line monthly reminder to keep an export.

### 3.12 Turning sync off

**Turn off sync on this Mac** removes this Mac from the library. Its local copy stays and no longer syncs. **Delete library** asks the user to type DELETE, then erases the library from the backend and removes access for every Mac. Each Mac keeps its local copy.

---

## 4. Architecture

```mermaid
flowchart LR
  subgraph Mac["Each Mac (main process)"]
    UI["Renderer windows"] -- "IPC, origin-tagged events" --> DB[("SQLite: library,\ndirty set, operations,\nshadows, inbox")]
    Engine["Sync engine"] --- DB
    Setup["Setup and backend care"] --- Engine
  end
  Engine -- "HTTPS: public.samma_* RPCs" --> PG
  Engine <-. "Realtime: 'changed'" .-> RT
  Setup -- "Management API" --> MAPI["api.supabase.com"]
  Setup -. "OAuth code exchange only" .-> Broker["Corvo token-exchange\nfunction"]
  subgraph Supa["Supabase project"]
    PG[("Postgres: schema samma")]
    RT["Realtime"]
    Auth["Auth + before-user-created hook"]
  end
```

- **Postgres** (§6, §7) holds the whole protocol, the permissions and the invariants. Samma Cloud and own projects run the same installer.
- **The sync engine** (§8–§12) runs in the main process. It owns the dirty set, frozen operations, push, pull, merging, the inbox, assets and verification. It lives in the main process because it has to run with only the tray open, it must be the only writer of sync state, and it reads SQLite directly.
- **Setup and backend care** (§10) create, find and connect libraries, and wake and upgrade projects when the user allows it.
- **The UI** (§3) runs only in the renderer and talks to the engine through `sync-*` IPC.

### 4.1 Where the code goes

| Path | What it holds |
|---|---|
| `resources/sync/migrations/NNNN_*.sql` | The installer, as ordered migrations inside the signed app |
| `src/helpers/sync/engine.js` | Scheduling, push, pull and acknowledgement |
| `src/helpers/sync/journal.js` | Triggers, origin context, the dirty set and operations |
| `src/helpers/sync/adapters/*.js` | One adapter per entity: field map, merge rules, ids, references and side-effect rules |
| `src/helpers/sync/merge/` | Markdown block merge, set merge and variants |
| `src/helpers/sync/blobs.js`, `assets.js` | Large values stored by hash; attachment manifests |
| `src/helpers/sync/setup/` | Management API client, setup state machine, discovery, pairing, backend care and the migration runner |
| `src/helpers/sync/verify.js`, `export.js` | Inventories, digests, the recovery view, export and restore |
| `src/components/settings/sync/` | The UI |
| `supabase/` | Samma Cloud project config, Edge Functions (token exchange, account deletion) and SMTP |
| `test/sync/` | Simulator, reference model and acceptance scripts |

### 4.2 What gets removed

These pieces are removed:
- OpenWhispr's sign-in: `src/lib/auth.ts` (built on better-auth), `tokenStore.js`, `accountScopeBinding.js`, `ReauthenticationScreen`, the Sign in item in `ProfileMenu` and `useSignInCloudNudge`.
- The dead `cloudApi.ts` services.
- `database.js`'s pending, upsert and mark-synced methods, with their IPC channels.

Each piece is retired only once its last reader has a replacement. For example, `NoteEditor.tsx` still calls `upsertNoteFromCloud` and `setNoteCloudBase` in its conflict action. The OpenWhispr columns (`cloud_id`, `sync_status`, `cloud_create_pending` and so on) are ignored at first and dropped later. Phase 0 reviews `mergeDuplicateCloudNotes`, which runs at every launch.

---

## 5. Identities

| Identity | What it is | Lifetime |
|---|---|---|
| `library_id` | A UUID for one person's library | Forever, across backends and moves |
| `instance_id` | A UUID for one installed backend: one Samma Cloud project, or one own project | The life of that install |
| `library epoch` | An integer that goes up on every move, restore or erase | Writers from before the bump are rejected |
| `device_id` | A UUID for one Mac's membership in one library | Until the Mac is removed |
| `writer_id` | A UUID for one Samma installation's database | Regenerated when the database is cloned or restored (§8.5) |
| Item `id` | A UUID for each row (§6.2) | Forever |

Deterministic ids are `uuidv5(library_id, key)`. Two Macs that add the same dictionary word therefore create the same row, and the id survives a move to another backend. Keys are folded with the `fold_key` function already in `database.js` (JavaScript `toLowerCase` of NFC text), and that function is the only definition of folding.

---

## 6. Data model

### 6.1 Tables (schema `samma`)

```
instance           instance_id, schema_version, mode ('own' | 'cloud'), min_writer_version,
                   enrollment_open, created_at
libraries          library_id, epoch, state ('active' | 'frozen' | 'moved' | 'erased'),
                   moved_to jsonb, policy jsonb, last_seq, head_hash, created_at
devices            library_id, device_id, auth_user_id, auth_session_id, name, model,
                   app_version, enrolled_at, last_seen_at, removed_at
invites            library_id, code_hash, created_by_device, expires_at, used_at, used_by_device
writer_receipts    library_id, writer_id, last_batch_no, request_hash, outcome jsonb, at
items              library_id, id, entity, seq, lifecycle_rev, deleted_at,
                   fields jsonb, field_revs jsonb, origin jsonb, created_at
blobs              library_id, hash, size, chunk_count, created_at
blob_chunks        library_id, hash, n, bytes
moves              library_id, move_id, source_epoch, target jsonb, state, cutoff_seq,
                   source_digest, target_digest, started_at, finished_at
schema_migrations  version, name, checksum, applied_at, applied_by
```

Notes:
- **`items` holds every entity**, keyed `(library_id, id)`, and an item's `entity` can't change after it's created. One table gives one indexed pull scan on `(library_id, seq)` and one place for invariants, and a new entity type needs no migration.
- **`fields` holds small values only.** A value over 64 KB is stored as a blob, and the field holds `{ "$blob": "<sha256>", "size": n }` (§11.1).
- **`field_revs`** maps each field to the `seq` of its last change. **`lifecycle_rev`** is the `seq` of the item's last create, delete or restore.
- **A delete keeps the row as a tombstone with no content.** `fields` and `field_revs` are emptied, and `deleted_at` and `lifecycle_rev` are set. v1 keeps tombstones forever, since each is a few hundred bytes. Purging them comes later, with a correct floor (§8.6).
- **`origin`** records `{ device_id, client_time }`. It's used only for display ("edited on MacBook Air"), never for ordering.

### 6.2 Entities and fields

| Entity | Id | Synced fields | Phase |
|---|---|---|---|
| `folder` | Random. Default folders use `uuidv5(library, "folder:default:" + key)` | `name`, `parent_id`, `sort_order`, `default_key` | 0 |
| `note` | `client_note_id` | `title`, `body` (= `content`), the `summary` group, `note_type`, `folder_id`, `participants`, `people_present`, `calendar_event_id`, `meeting_type`, `audio_duration_seconds`, `created_at`, `transcript_edition` | 0 (`transcript_edition` in 3) |
| `transcript_edition` | `uuidv5(library, note_id + ":" + content_hash)` | `note_id`, `blob`, `format_version`, `speaker_labels`, `parent_edition`, `created_by_device` | 3 |
| `person` | Person UUID | `display_name`, `invite_contacts` | 3 |
| `voice_sample` | Sample UUID | `person_id`, `evidence_key`, `embedding`, `embedding_version`, `polarity`, `provenance`, `created_at`. Pushed only when `syncVoiceSamples` is exactly true, and never to Samma Cloud before end-to-end encryption | 3 |
| `dictation` | `client_transcription_id` | `text`, `raw_text`, `provider`, `model`, `language`, `audio_duration_ms`, `status`, `created_at` | 2 |
| `dictionary_word` | `uuidv5(library, "dict:" + fold(word))` | `word`, `source` | 2 |
| `snippet` | `uuidv5(library, "snippet:" + fold(trigger))` | `trigger`, `body` | 2 |
| `template` | `actions.client_id` for a custom template; `uuidv5(library, "builtin:" + builtin_key)` for an edited built-in | `kind`, `name`, `description`, `prompt`, `sections`, `icon`, `sort_order`, `output` | 2 |
| `conversation`, `message` | `client_conversation_id`; a new `client_message_id` | Conversation: `title`, `archived_at`, `source_note_id`, fork fields. Message: `conversation_id`, `role`, `content`, `metadata` (allow-listed), `turn_id`, `predecessor_id` | 4 |
| `asset` | `uuidv5(library, "asset:" + hash)` | `note_id`, `kind`, `size`, `hash`, `name`, `ready` | 4 |

**Field groups.** Some fields only make sense together, so they're versioned as one value. The **`summary` group** is `{ enhanced_content, enhancement_prompt, enhancement_template_id, enhanced_at_content_hash }`. A summary can therefore never end up paired with another Mac's template or digest.

**Never synced**:
- `source_file`, which is a local path.
- API keys and connector logins.
- Calendar events and contacts, which each Mac syncs itself.
- Speaker embeddings and local profile ids. `suggestedProfileId` is stripped from transcripts. Format 1 also strips `personId`. This build writes format 2, which keeps each segment's `personId` and still strips embeddings and local profile ids. A reader parks a transcript format it does not implement and does not wipe the local transcript.
- Voice samples, unless library policy `syncVoiceSamples` is exactly `true`. A missing key does **not** mean on (the exception to the usual missing-key rule below). Samma Cloud keeps sample sync off until the samples are end-to-end encrypted. Person names and invite-contact links sync with the library by default.
- Device settings and analytics.
- Audio, until phase 4.
- Everything the fork marks as device-only.

**Messages** are rows of their own. They're ordered by a canonical `(turn_id, predecessor_id)` chain with a deterministic tie-break, not by local integer ids, and rendering and forking both use that order.

### 6.3 Local tables (SQLite)

```
sync_binding       library_id, instance_id, epoch, device_id, writer_id, cursor,
                   state, backend jsonb (url, publishable key, mode)
sync_membership    entity, local_id, item_id, library_id         -- which rows belong to which library
sync_dirty         entity, item_id, generation, fields_changed json, deleted
sync_ops           batch_no, writer_id, request_hash, request_bytes, state ('frozen' | 'sent' | 'done'),
                   items json   -- per item: expected revs, lifecycle rev, patch, local generation
sync_shadow        entity, item_id, seq, lifecycle_rev, field_revs json, fields json, unknown json
sync_inbox         item_id, entity, raw json, waiting_for json, attempts, reason
sync_blobs         hash, state ('local' | 'uploading' | 'remote' | 'missing'), size
sync_evicted       entity, item_id                    -- removed locally by retention, not deleted
sync_decisions     id, kind, item_id, detail json, created_at, resolved_at
```

Every local row carries a `generation`, which the journal triggers increment (§8.1).

The existing UUID columns become item ids: `client_note_id`, `client_folder_id`, `client_conversation_id`, `client_transcription_id`, `client_dict_id`, `client_snippet_id` and `actions.client_id`. `agent_messages` gains a `client_message_id` column. The local migration is guarded with `user_version >= 6 && < 7`, following the rule at `database.js:2746`.

**Membership.** A local row syncs only if `sync_membership` says it belongs to the bound library. Rows that existed before the Mac connected are offered once as an import, with counts (§3.3, §3.4). Signing out or being removed seals the binding: those rows stay on the Mac with their membership. Connecting to a different library never uploads them unless the user deliberately imports them.

---

## 7. The backend contract

### 7.1 Permissions

- The Data API doesn't expose schema `samma`, so REST and GraphQL can't reach its tables.
- **The client role has no table privileges at all.** `authenticated` gets `EXECUTE` on the `public.samma_*` functions and nothing else. In the same transaction that creates the functions, the installer revokes `EXECUTE` from `PUBLIC` and `anon` on every signature, overloads included.
- **The functions are `security definer`, owned by a dedicated role, `samma_api`.** That role can't log in, owns no tables and has no `BYPASSRLS`. It holds exactly the table and column privileges the protocol needs, and row-level security still applies to it, so a bug in a function can't reach across libraries. Every function sets `search_path = ''` and uses fully qualified names.
- Some operations touch `auth.users`, `auth.sessions` or other libraries' rows: removing a device, redeeming an invite and erasing a library. They run in separate, smaller functions, owned by a second role that has only those rights.
- Every function first calls `samma.caller()`. It resolves `auth.uid()` and the JWT's session id to an active device of an active library at the expected epoch, or refuses the call. **Because the check runs on every call, removing a device takes effect on its next request**, not when its token expires.

### 7.2 Functions

| Function | What it does |
|---|---|
| `samma_cloud_enroll(p_device jsonb)` | Creates the confirmed email account’s library on first enrollment and binds each live session to one device. Returns instance, library, device and epoch. |
| `samma_hello(device jsonb)` | Returns the library's state: epoch, state, `moved_to`, policy, `last_seq`, `head_hash`, schema version, `min_writer_version` and storage. It updates `last_seen_at` and registers nothing. |
| `samma_push(epoch, writer_id, batch_no, request_hash, items jsonb)` | Applies one numbered batch (§8.3). |
| `samma_pull(epoch, cursor, max_items, max_bytes)` | Returns the next page (§8.6). |
| `samma_get_blob(hash, from_chunk, max_chunks)` / `samma_put_blob_chunks(...)` | Move large values in 1 MB chunks (§11.1). |
| `samma_inventory(epoch, at_seq, page_token)` | Returns one page of an immutable inventory taken at a fixed point (§12.1). |
| `samma_create_invite()` | Creates a one-time pairing code for adding a Mac (§10.6). Rate-limited. |
| `samma_redeem_invite(code, device jsonb)` | Binds the caller's new anonymous user and session to the library as a device. |
| `samma_devices()`, `samma_remove_device(device_id)` | List devices; remove one. Removal deactivates the device and deletes its auth sessions, and on own projects deletes its anonymous user too. |
| `samma_set_policy(policy jsonb, expected_rev)` | Sets the library-wide category switches (§11.3). |
| `samma_move_*` | The move protocol (§12.2). |
| `samma_erase_library(confirm)` | Bumps the epoch, marks the library erased and purges its content. |
| `samma_self_test()` | Runs checks inside the database (§10.8). Never trusted on its own. |

### 7.3 Who can create a user

**On own projects**, setup turns email, phone and social sign-in off and turns **anonymous sign-ins on**. It gates them with a **before-user-created hook**, `samma.before_user_created`, which is a Postgres function. Supabase Auth calls the hook inside the sign-up transaction and passes it the new user, including the metadata the client sent. The hook rejects any sign-up whose `user_metadata.samma_invite` doesn't match an unexpired, unused invite. As a result:

- Nobody can create a user on an own project without a fresh invite, and only setup (holding management authority) or an enrolled Mac can make one.
- Each Mac is its own Supabase user. No login is shared, no Mac holds a secret key, and there's no placeholder email.
- Even if the hook were misconfigured, a user who hasn't redeemed an invite isn't a device, so `samma.caller()` refuses it.

The gate has to be the hook rather than the global sign-up switch: the Supabase Auth source shows that turning sign-ups off also refuses anonymous sign-ins.

**On Samma Cloud**, sign-in uses email codes. When `enrollment_open` is on, a first sign-in creates the library. Closing enrollment blocks new email sign-ups and first libraries. Existing accounts with a library can still enroll another session. Anonymous sign-ups require a live invite even when email enrollment is open. Other providers are refused.

---

## 8. The sync protocol

### 8.1 Recording local changes

SQLite triggers on every synced table write to `sync_dirty` and bump the row's `generation`. **They only do so when the connection's origin is `user`.** The origin is a function registered on the connection (as `fold_key` is), and it's set for the length of a synchronous transaction:

| Origin | Set by | Journaled? |
|---|---|---|
| `user` (the default) | Every ordinary write path | Yes |
| `remote` | Applying pulled changes | No |
| `merge` | Writes a merge produces | **Yes, explicitly**: the merge code journals them in the same transaction |
| `maintenance` | Retention purges, seeding, id backfills and local migrations | No. Retention also records `sync_evicted`, so a pull doesn't bring the row back |

Origins can't leak from one write to another. The library uses one SQLite connection (`database.js:1199`), better-sqlite3 is synchronous, and no `await` is allowed inside a journaled transaction. The triggers cover both soft deletes (`UPDATE … SET deleted_at`) and hard deletes.

**Local retention isn't deletion.** A Mac that keeps 30 days of dictations removes older ones locally. Those dictations stay in the library and on other Macs. If library-wide retention is ever wanted, it will be a separate policy.

### 8.2 Freezing an operation

The engine keeps **at most one batch in flight per writer**. It builds the batch in one SQLite transaction:

1. Take dirty rows, up to 200 items or 1 MB of patch.
2. For each row, compute the patch against the shadow: `set` for changed fields, `clear` for fields deliberately emptied, or `delete`. Record **`expected`**, the shadow's revision of every touched field plus `lifecycle_rev`.
3. Write the batch to `sync_ops` with the next `batch_no`, the exact request bytes, their hash and each item's local `generation`. The batch is now frozen, and every retry sends exactly these bytes.

A field never appears in both `set` and `clear`. A patch names only fields this app version knows, and unknown fields are never sent (§8.7).

### 8.3 Push

`samma_push(epoch, writer_id, batch_no, request_hash, items)` runs under the library's row lock, the same lock that hands out sequence numbers:

1. **Check the epoch and state.** A stale epoch, or a frozen, moved or erased library, gets `moved_or_frozen` with the reason. Nothing is applied, and the batch stays queued on the Mac.
2. **Check the receipt.**
   - If `batch_no` equals the writer's last receipt, return the stored outcome when `request_hash` matches, or refuse when it doesn't.
   - If `batch_no` is older, refuse without running anything.
   - If it isn't exactly the next number, refuse and return the expected number.
3. **Apply each item in its own savepoint.**
   - *Create* (`expected.lifecycle_rev = 0`): insert the item if it's absent. If it exists and is identical, it's the same create (`equivalent`). If it exists and differs, return `conflict` with the server's snapshot.
   - *Patch*: apply it if every touched field's revision and the lifecycle revision equal `expected`, and give each changed field a new sequence number. Otherwise return `conflict` with the server's current fields, revisions and lifecycle. Nothing is applied partially.
   - *Delete*: the same preconditions. On success, tombstone the item and bump `lifecycle_rev`.
   - Validation can return `rejected` with a code. It checks sizes, the entity name, the shape of references, and for folders the folder graph (§9.4).
4. **Number and record.** Each changed item gets its own sequence number. The receipt `(writer_id, batch_no, request_hash, outcome)` is stored in the same transaction.
5. **Broadcast "changed"** (§8.8).

For each item, the reply carries the outcome and **the exact field revisions applied**.

### 8.4 Acknowledgement

The Mac processes the reply in one SQLite transaction:
- **For each `applied` or `equivalent` item**, write the applied revisions and values into the shadow. If the row's generation still equals the frozen generation, clear the row from `sync_dirty`. If it has moved on, keep it dirty, and the next batch diffs it against the new shadow. An earlier acknowledgement never clears later typing.
- **For each `conflict`**, merge (§9) using the batch's **original base**, the server's snapshot and the current local row. The result becomes a new dirty change against the server's revisions.
- **Mark the batch `done`.** A push acknowledgement **never moves the pull cursor**.

If a reply is lost, the Mac retries the batch with identical bytes, and the receipt returns the original outcome. That holds even if other Macs wrote to the same rows in between.

### 8.5 Clones and restores

A Mac restored from Time Machine, or migrated to new hardware, carries an old `writer_id` and old batch numbers. To detect this, the writer id is also stored in the keychain, keyed to the database's path and inode. A mismatch at launch means a clone or restore. The database then gets a new `writer_id`. Its in-flight batch is first checked against the old writer's receipt, so an ambiguous send isn't applied twice. A reconcile (§12.1) runs before ordinary sync resumes.

### 8.6 Pull

`samma_pull(epoch, cursor, max_items, max_bytes)` is **a single SQL statement**, so the page, the epoch and the head all come from one snapshot. It returns items with `seq > cursor` in `seq` order and stops before either limit, **but it always returns at least one item**. Because blobs travel separately, every item is small. Each item appears once, in its latest state.

The engine applies a page in one SQLite transaction with origin `remote`:
- **No dirty local change:** write the server's version through the adapter and update the shadow.
- **Dirty local change:** merge (§9).
- **A required parent is missing**, such as a message without its conversation: store the raw item in `sync_inbox`, and add it locally once the parent arrives. A nullable link, such as a note's folder, is left empty for now with a deferred link, and a newer local move cancels the deferred link.
- **The item can't be applied**, because of bad data or an unknown entity: it also goes to `sync_inbox`, and is retried after an app update or a repair.

The rows, shadows, inbox and new cursor are all saved in that transaction. The cursor advances to the last item delivered.

**Server regression.** Suppose `samma_hello` reports a head below this Mac's cursor, or a different `head_hash` for a cursor this Mac has already seen. Then the server was restored from a backup. The engine stops, reconciles against an inventory (§12.1) and re-sends what the server lost. A regression never causes anything to be deleted.

**Purging tombstones** is left out of v1. When it's added, it will atomically advance a floor to the highest purged `seq`, and `samma_pull` itself will refuse cursors below that floor.

### 8.7 Unknown fields and newer versions

- A patch names only fields its app version knows. The server applies patches to its current JSON, so fields a newer app wrote survive an older app's edits.
- An older app deleting an item it doesn't fully understand sends `expected` revisions for every field the server returned. If a newer app has changed an unknown field since, the delete conflicts instead of destroying that field.
- Unknown entities go to `sync_inbox` and are imported once the app is updated.
- Each incompatible change raises `min_writer_version`. `samma_push` refuses older writers with "Update Samma to keep syncing". Those writers can still pull and export.

### 8.8 Near-instant updates

`samma_push` calls `realtime.send({ seq, device_id }, 'changed', 'samma:lib:' || library_id, true)`. The call sits in its own exception block, so a failed broadcast can never fail a push. A policy on `realtime.messages` lets only the library's active devices receive on that topic, and lets no client send. Macs subscribe privately with their own session. The message carries no content, and the data itself still moves by pull. Between online Macs, expect a delay of 1–3 seconds.

If Realtime is unavailable, the engine pulls:
- at launch, on wake and when the network returns;
- on focus, at most every 30 seconds;
- after a push that shows the head is ahead;
- every 5 minutes, or every 15 minutes on battery with no window open.

### 8.9 Applying remote data never starts work

After a page commits, the engine emits one event per changed item, tagged with its origin (`note-synced` and so on). Renderers use these to refresh lists, open editors, counts, mirrors and search. **No listener may start an AI summary, a recording, a connector action or any paid call because of a remote event.** In particular, `meetingReportTrigger.ts` listens to note updates today and must ignore `origin: remote`. A test asserts that downloading a library triggers no model call, no connector call and no network request other than sync.

---

## 9. Merging

Every merge is three-way. The shadow is the base, and the server's snapshot and the local row are the two sides. The rule used depends on the field, not the entity.

### 9.1 Scalars

This covers the title, folder, flags, template and short text:
- If only one side changed the field, that side wins.
- If both sides made the same change, that value stands.
- If both sides made different changes, **the server's committed value stays**. The local value is kept in `sync_decisions` as "Title also changed to 'X' on this Mac". Settings lists it with **Use this**, which makes a normal edit. The result is the same on every Mac, because every Mac sees the same committed value.

### 9.2 Note bodies (Markdown)

tiptap-markdown can re-serialize the same content differently without any real edit, and the editor writes the whole document on every change. So the merge works like this:

- **Compare structure, not bytes.** Bodies are parsed into blocks using the editor's Markdown dialect (tables, task lists, mentions, tutorial image references). A difference that disappears once the serializer's output is normalized isn't an edit.
- **Merge only edits that are provably separate.** If the two sides changed different blocks, combine them and keep the original bytes of the unchanged blocks.
- **Treat tables, code blocks, mentions and image references as single units.** Two edits to the same table aren't merged.
- **Everything else produces a variant** (§9.5): overlapping blocks, unknown syntax, a parse failure. Text is never spliced in a way that could break the Markdown.
- **The editor saves with the revision it started from.** A remote change can arrive while the user types. The pending save is diffed against its own base and merged like any other change, so it can't look like a fresh edit on top of the new content.

Fixture tests cover opening and closing a note without typing, typing one character in a list, IME composition, a remote change during Undo, and an assistant rewrite.

### 9.3 Sets

`participants` merges by a stable key for each person: the email, or else a normalized name plus calendar id. Each side's additions and removals are applied against the base. Two entries that might be the same person stay as two entries.

### 9.4 Folders

**The server checks folders as a whole graph**, inside `samma_push` and under the library lock:
- no cycles;
- at most one level of nesting, so a subfolder can't contain folders;
- names unique wherever the fork requires it (across both levels within a space).

A move that would break a rule is `rejected` with the reason. On a name clash, the later commit gets " (2)", chosen by the server, so every Mac sees the same name.

When a folder's tombstone arrives, the adapter moves its notes to the library root as a `merge` write, so this happens on every Mac.

### 9.5 Variants

A variant is a complete copy of the side that lost: the original base plus that side's changes. It's saved as a new item with the stable id `uuidv5(library, "variant:" + item_id + ":" + batch identity)`. Retrying the same conflict produces the same variant, never a second one. The Mac whose change lost creates the variant and pushes it, so every Mac shows the same primary and the same variant.

**An edit after a delete**: the delete stands, and the edit becomes a variant named "Recovered: …".

**Resolving** ("Use that version") is a compare-and-set against the exact revisions both versions had when the user compared them. If either has changed since, the user is shown the new state instead.

### 9.6 Why not a CRDT now

A Yjs document per note would merge concurrent typing exactly, and Tiptap has a Yjs binding. But one person rarely edits the same paragraph offline on two Macs, and a CRDT can't judge whether two rewrites of a conclusion make sense together anyway. It also has real costs:
- a canonical first conversion of every note;
- storing and compacting binary updates;
- mapping assistant, CLI and import edits onto Yjs transactions;
- keeping the Markdown in step for the mirror, export and search.

So v1 ships conservative merges with variants. It measures how often variants appear and how often users resolve them, using opt-in counts with no content. The note format carries `body_format: "markdown/1"`, so `"yjs/1"` can come later behind a minimum-writer gate.

### 9.7 Transcripts

v1 doesn't merge transcripts segment by segment. The fork's serializer drops segment ids (`serializeTranscriptSegments` in `src/utils/transcriptSpeakerState.ts`), and the parser reassigns `stored-${i}` by position. A segment id therefore doesn't identify the same speech across edits. Instead:

- A transcript is an immutable **edition**: the serialized segments stored as a blob, with `suggestedProfileId` stripped.
- Renaming or correcting a speaker creates a new edition whose `parent_edition` is the old one. The note points to its current edition.
- If two Macs create different editions from the same parent, the committed one stays current and the other is kept as a variant edition. The note shows "Another version of this transcript was saved from MacBook Air".
- Segment-level merging becomes possible once segment ids are kept end to end, which is a prerequisite in phase 3.
- During a live recording, the note's other fields sync normally. The edition is created when the recording stops, or at the next launch if the recording was interrupted.

---

## 10. Setting up and looking after your own Supabase

### 10.1 Authority

| Credential | Where it is kept | What it's for |
|---|---|---|
| Management grant (OAuth or access token) | During setup only. Afterwards, only on the one Mac that opted into backend care | Creating, configuring, waking and upgrading the project; enrolling a Mac when no other Mac can pair it |
| Device session (anonymous user) | Each Mac has its own | Syncing |
| Secret key, database password | **Nowhere.** Never read, never kept | — |

Setup generates the database password, uses it to create the project and then discards it. If it's ever needed, Supabase can reset it (`PATCH /v1/projects/{ref}/database/password`). Management credentials never appear in renderer processes, crash reports or diagnostics.

### 10.2 Scopes

| Scope | Used for |
|---|---|
| `organizations:read` | The organization's name and plan; region recommendations |
| `projects:read` | Finding the library's project; status |
| `projects:write` | Creating the project; restoring it when paused |
| `database:write` | Installing and upgrading; discovery queries; writing a setup invite |
| `auth:read`, `auth:write` | Checking and setting the sign-in configuration and the hook |
| `secrets:read` | The publishable key, requested with secret values masked (`reveal=false`) |

Verification probes the Data API from outside. A request selecting the private schema must return PGRST106 (schema unavailable), so setup needs no REST management permission.

Supabase can limit a grant to specific projects, but a project created later falls outside that limit. Setup therefore asks for access to the organization's projects. Once Supabase's project-scoped grants are generally available, backend care re-authorizes for the Samma project alone.

### 10.3 Backend care

If the user said yes on Screen 4 (§3.3), that one Mac keeps the management grant so that it can:
- wake the project when sync gets HTTP 540 (paused), with `POST /v1/projects/{ref}/restore`, then poll until `ACTIVE_HEALTHY`;
- apply schema upgrades (§14);
- re-check the configuration daily (§10.8).

Without backend care, each of these becomes a one-click prompt on whichever Mac notices first:
- "Your Supabase project is paused. [Wake it up]" opens the project page, where Supabase shows **Resume project**.
- "Samma needs to update your database. [Update]" runs the approval flow once.

Sync keeps working locally either way.

If a restore is refused with 402, most likely because two other free projects are active, the prompt says so and links to the projects page. If a project has been paused for nearly a year, Samma warns at launch.

### 10.4 The authorization flow

- **Token exchange.** Supabase's token endpoint requires the client secret, so the code exchange, refreshes and revoke all go through **one Corvo Edge Function, `supabase-oauth`**. The function only acts for setups it recorded:
  - The Mac starts a setup there and gets a state value tied to a fixed redirect, Supabase's endpoint and a 10-minute expiry.
  - The function exchanges a code only for a state it issued, only once, and with a rate limit.
  - It stores only the pending state, and it never logs bodies or tokens.
  - PKCE still binds the code to the Mac that started the setup.
- **Redirect.** If Supabase accepts a loopback URL, the redirect goes there through `oauthLoopbackFlow.js`. Otherwise it goes to a static page on the Samma site, which forwards the code to the loopback port carried in `state`. Slack and Linear already use this pattern, and the page never sees tokens.
- **After setup**, the grant is revoked through the function unless the user chose backend care.
- **Access tokens** (§3.5) go straight to the Management API, with no Corvo server involved.

### 10.5 The setup state machine

Each step is saved in SQLite as it finishes, and each checks the current state before it acts. The user can close the window or quit, and setup resumes.

| # | Step | Checked first | Action |
|---|---|---|---|
| 1 | Authorize | The grant is valid and has the needed scopes | §10.4; if a permission is missing, name it |
| 2 | Discover | — | Look for an existing library (§10.7). If one is found, go to step 8 |
| 3 | Confirm | The organization's plan is Free, with fewer than two active free projects | Show §3.3 Screen 2 |
| 4 | Create | Whether a project already carries this setup's install marker | First save an **install intent**, a random nonce. Then call `POST /v1/projects` with `name: "Samma"`, `organization_slug`, a generated `db_pass`, `region_selection: { type: "smartGroup", code }` and a `db_sql` that records the nonce (`comment on schema public is 'samma-install:<nonce>'`, under the 1 KB limit). If the reply is lost, the step becomes "Finding the project you just created": scan for the marker and wait for projects still starting. It never creates a second project. |
| 5 | Wait | The project's status | Poll every 5 seconds until `ACTIVE_HEALTHY`. On `INIT_FAILED`, offer to delete and retry |
| 6 | Install | `samma.schema_migrations` | Apply migrations (§14) and create the library and instance rows |
| 7 | Lock | The auth config | Call `PATCH /v1/projects/{ref}/config/auth`: email, phone and social sign-in off; anonymous sign-ins on; the before-user-created hook pointed at `samma.before_user_created`; refresh-token rotation on. Then read the config back (`auth:read`) and probe from outside (§10.8) to confirm. |
| 8 | Enrol | A device row for this Mac | Write a one-time invite through SQL, using management authority. Sign in anonymously with it, then call `samma_redeem_invite`. The invite never leaves the Mac. |
| 9 | Import and upload | The cursor and the import decision are saved | §12.3 |
| 10 | Release | — | Revoke or forget the grant, unless the user chose backend care |

### 10.6 Pairing

On an enrolled Mac, `samma_create_invite()` returns a random 128-bit code. The server stores only its hash. The code is valid for 10 minutes and can be used once, and at most 5 can be outstanding.

The pairing link is `samma://pair#v1.<base64url({ url, publishable_key, code, library_name })>`. The project URL and publishable key are public, and the code is the only secret. Because the payload is in the URL fragment, it never reaches a server.

The new Mac signs up anonymously with `user_metadata.samma_invite = code`, and the hook admits it. `samma_redeem_invite` then binds the new user and session as a device, marks the invite used and clears the metadata.

A leaked link works for 10 minutes and only once. The Devices list shows every enrolment, and the other Macs announce each new device: "MacBook Air joined your library. [Not me? Remove]".

### 10.7 Discovery

Samma identifies a library's project by its install marker and its `samma.instance` row, never by its name. For each project the grant can see:
- If the project is active, query `samma.instance` and `samma.libraries`.
- If it's paused, look for its marker in Samma's local setup history, or offer to wake it.

If one account holds several libraries (rare), Samma lists each with its organization, item counts and the Mac it was last used from, and asks which one.

### 10.8 Verifying from outside

A self-test inside a misinstalled database can't vouch for itself. So after install, after every upgrade, and daily under backend care, the Mac checks from outside:
- REST at `/rest/v1/` and GraphQL, as `anon` and as a device: no `samma` objects and no tables are visible, only the `samma_*` functions;
- each function as `anon` is refused, and as a removed device is refused;
- a sign-up without an invite is refused;
- the auth configuration, read back, matches what was set;
- Realtime: a device can't join another library's topic.

Then `samma_self_test()` checks from inside: RLS is on, grants are exactly as installed, function owners and `search_path` are right, and the hook exists. If any check fails, sync stops for that library and Samma shows the fix.

---

## 11. Content beyond small fields

### 11.1 Blobs

Values over 64 KB, such as long note bodies, transcript editions and later attachments, are stored once per library by their SHA-256 hash, in 1 MB chunks. The hash is verified on arrival. Pull returns only small items, and the Mac fetches the blobs it lacks in a separate loop that's resumable and bounded in bytes. A Mac uploads blobs before the items that reference them, and the server refuses an item that references a blob it doesn't have.

This design removes every way a page could be too big to deliver. It also lets a ten-year library sync on a laptop without ever building one huge request.

### 11.2 Attachments

Tutorial notes already reference PNG files that the Markdown mirror tracks. Until phase 4, an asset manifest syncs (name, size, hash and which Mac has the file), and the UI is honest about it: "Text synced · 3 images only on MacBook Pro". In phase 4 the files move into Supabase Storage. That brings resumable uploads, a folder per library protected by RLS, downloads on demand and garbage collection after a grace period. Attachments are then included in moves and exports.

### 11.3 Library policy

Which categories sync is set by a library-wide policy (`libraries.policy`), changed with compare-and-set, so every Mac agrees. A missing key means the category is on, except `syncVoiceSamples`: voice samples leave the device only when that key is exactly `true`. Dictation history defaults to on, as the owner decided, with the three ways off in §3.8. Sample sync stays off on Samma Cloud until the samples are end-to-end encrypted.

Turning a category off **pauses** it: Macs stop sending it, and the library keeps what it already has, unless the user also chooses to delete it. Turning it back on runs an upload of just that category with a cutover point, so nothing from the gap is missed.

---

## 12. Verification, recovery and moves

### 12.1 Inventories and reconcile

`samma_inventory(epoch, at_seq, page_token)` pages through an immutable list taken at a fixed point. Each entry has the id, entity, lifecycle and field revisions, and content hash. The Mac compares that list with its own, then applies changes above that point. The rules:
- **The library has an item and this Mac doesn't:** download it.
- **This Mac has an item, with a shadow, that the inventory lacks:** remove it locally only if the inventory is complete and verified and the shadow proves the item was acknowledged. Anything dirty or unclassifiable is kept and listed in Settings.
- **This Mac has an item with no shadow:** offer it as an import.

Reconcile runs on clones, on server regression, after a long time offline (once purging exists), and from **Repair sync**.

### 12.2 Moves

A move transfers a library between instances, with exactly one writable copy at every moment:

1. **Destination ready.** It's set up and verified empty, or it holds this same move being resumed. Its identity is checked by both its install marker and its `instance_id`.
2. **Freeze.** Under the source library's lock, record the cutoff `H`, bump the epoch and set `state = frozen`. From then on, pushes to the source get `moved_or_frozen` and stay queued on their Macs.
3. **Copy** every item at or below `H`, including tombstones, unknown entities and their revision histories, plus every referenced blob.
4. **Verify.** Compute an ordered digest of `(id, entity, revisions, lifecycle, content hash)` on both sides. Any mismatch stops the move.
5. **Activate** the destination. Then set the source's `state = moved` and its `moved_to`, for this library only.
6. **Switch Macs.** Each Mac sees `moved_to` on its next contact and enrols on the destination with the pairing invites the move created in step 5. It then **replays its queued operations against their original bases** there.

Both ends record every transition. A crash after activation recovers forward. The source unfreezes only if there's proof the destination never activated. Deleting the source is a separate step, offered after verification (§3.10).

### 12.3 First upload and import

Before uploading, the Mac takes a snapshot of the local rows eligible for import, with their generations, and reads the library's inventory. It classifies each row as identical, different, deleted in the library, or local-only, and shows the counts (§3.3, §3.4). Then it uploads, journaling any edits made during the scan. The import is complete only once every row in the snapshot has a recorded outcome.

### 12.4 Export

**Export library** writes a versioned folder containing:
- every item as JSON, with its ids and revisions;
- bodies as Markdown, and transcripts;
- the attachment inventory, plus the attachment files this Mac has;
- a manifest of hashes.

**Restore from export** previews the counts and imports into a new or empty library. It's the last-resort recovery when every Mac and the project are gone, and it's part of the acceptance tests.

---

## 13. Samma Cloud

| Area | Decision |
|---|---|
| Project | One Supabase project on the **Free plan** (owner decision, 2026-12-11), with `mode = 'cloud'`. One library per email account. If Samma ever charges, the backend moves to a paid plan. |
| Free-plan limits | 500 MB database, 5 GB egress and 50,000 monthly active users; no downloadable backups; the project pauses after 7 days without activity. Every Mac holds its whole library, so the Macs are the backup: a lost or reset Cloud database is rebuilt by re-uploading (§12.3). A paused project is resumed by the owner in the dashboard; until then Macs keep working locally and show "Samma Cloud is unavailable right now". The load job (below) alerts well before the limits. The Cloud project counts toward the owner's two active free projects. |
| Sign-in | Email code: `signInWithOtp`, then `verifyOtp({ email, token, type: "email" })`. The "Magic link" and "Confirm sign up" templates contain only `{{ .Token }}`. Other Macs sign in by email or pair. |
| Email | Custom SMTP through **Resend** (owner decision, 2026-12-11), from a domain Corvo Labs controls, because Supabase's built-in email only reaches the organization's own team, two messages an hour. `rate_limit_email_sent` is set explicitly. |
| Price | **Free** (owner decision). If traffic ever justifies a paid tier, existing users get a grace period. New sign-ups close first, by turning off `instance.enrollment_open`, which needs no app release. |
| Load | Daily at 09:15 UTC, pg_cron calls the load function through pg_net. It reports database bytes, item/change/blob/chunk counts, libraries, devices and seven-day active devices. At 350 MB (70% of 500 MB) it emails the owner through Resend when alert secrets are configured. Egress, billed MAU, Realtime and function usage require provider metering. |
| Library limits | Defaults in the instance row are 16 MiB of live items, blob metadata and chunks, 120 push/upload requests per minute and 16 active devices. The byte limit leaves room for several personal libraries plus indexes and other database overhead. Two writes per second allows catch-up bursts while bounding sustained load. The device limit accommodates replacements and pairing. |
| Data use | **None beyond running sync** (owner decision): no analytics, no training, no sharing. Operational metrics carry no content: error rates, latency and counts. |
| Deletion | The enrolled email owner confirms erase. The database retains an erased marker and purges content in one transaction. A separate, retryable service-role step deletes the auth account when requested. It bumps the epoch first, so a Mac running in the tray can't recreate the library. |
| Region | One region, US East (owner decision), named on the consent screen. |

---

## 14. Schema upgrades over years

- **Shipping and applying.** Migrations ship inside the signed app as numbered files with checksums. Each one is applied in **one request and one transaction**: take an advisory lock, re-read the ledger, check that the previous migration is present, apply, record, commit. If the reply is lost after the commit, re-reading the ledger detects it.
- **Who runs them.** On own projects they run through `POST /v1/projects/{ref}/database/query`, under backend care or a one-time approval. On Samma Cloud, Corvo runs them before shipping the app version that needs them.
- **Expand, then contract.** Every change keeps working for the previous app version. Most changes need no migration at all, because new fields and new entities live in `items` (§8.7).
- **Drift.** Beyond the checksum ledger, the outside check (§10.8) catches drift in grants, owners, policies and functions.
- **A stop switch.** Upgrades roll out to a small group of own projects first, chosen as a percentage keyed to `instance_id`. If one fails, Corvo can pause further upgrades through the update manifest.
- **Macs that never update** keep working until `min_writer_version` passes them. After that they can still pull and export, and they're told to update.

---

## 15. Security and privacy

### 15.1 Who can read a library

| | Samma Cloud | Your own Supabase |
|---|---|---|
| The user's Macs | Everything | Everything |
| Corvo Labs | Everything stored, by necessity, used only to run sync | Nothing is stored. During browser approval and refreshes, the management grant passes through Corvo's exchange function. With an access token, nothing passes through at all |
| Supabase | As Corvo's host | As the user's host |
| Admins of the Supabase organization | Corvo's staff | Whoever the user has made an admin |
| Anyone with the project URL and publishable key | Only their own library | Nothing: sign-ups need an invite, and no table is reachable |

### 15.2 Threats

| Threat | Answer |
|---|---|
| The publishable key and URL are public | There are no table privileges, every function checks for an active device, and sign-ups need an invite. |
| A lost or stolen Mac | Remove it from another Mac. Its device row is deactivated and its sessions deleted, so its very next request is refused. It holds no management credential, unless it was the backend-care Mac; in that case, also revoke the grant in Supabase, which Settings links to. FileVault protects the local copy, since removal doesn't erase it. |
| A removed Mac tries to come back | It needs a fresh invite from an enrolled Mac, or fresh management approval. |
| A leaked pairing link | It lasts ten minutes, works once, and the other Macs announce the new device with "Not me? Remove". |
| A fake client abuses Corvo's exchange function | The function exchanges codes only for states it issued, with a fixed redirect and provider and with rate limits, and PKCE binds each code to the Mac that started it. It can't prove that every install is genuine; the access-token path avoids it entirely. |
| The management grant on the backend-care Mac is stolen | It reaches whatever the grant allows in that organization. It's encrypted with a key held in the keychain and stays in the main process, and Settings explains how to revoke it in Supabase. |
| A malicious batch | Size limits per field, item, batch and library; JSON validated in SQL; no dynamic SQL; the folder graph checked on the server. |
| A misinstalled backend | Outside verification after every install and upgrade (§10.8). |
| Device-only chats | They stay on the Mac. Chats only sync in phase 4, after a privacy contract that can withdraw a conversation everywhere (§16). |

### 15.3 Honest copy

The UI never says "only you can see it" or "nothing can be lost". It says who hosts the data, who could access it (§15.1), and exactly what's on which Mac (§3.7).

### 15.4 Samma Cloud consent

> **What's stored**: your notes, summaries, folders, dictation history, dictionary, snippets and templates (and later transcripts and chats). Not your audio, API keys or calendar.
> **Who can see it**: you. Corvo Labs staff only when you ask for help or to keep the service running. It's stored with Supabase in [region].
> **What we do with it**: nothing except sync it between your Macs. No analytics, no training, no selling, no sharing.
> **Leaving**: export or delete everything any time in Settings → Sync, or move it to your own Supabase.

### 15.5 Logs and diagnostics

Logs and diagnostics never contain content: no titles, no hashes of meeting content, no tokens and no SQL parameters. Diagnostics carry ids, counts, codes, revisions, the binding epoch, the age of the oldest pending change and a case id for support.

### 15.6 Room for end-to-end encryption

The field format reserves `{ "$enc": { "v": 1, "kid": …, "ct": … } }`. Shipping encryption needs key distribution between a person's Macs (pairing can carry the keys), rotation, recovery, and key rotation when a device is removed. In that mode, server-side search wouldn't work.

---

## 16. Phases

**Phase 0: prove the protocol.** The only UI is a developer setting. Disposable projects are set up by hand: the dev project in `.env.local`, holding two libraries on one project. The phase covers:
- notes (title, body, folder reference, summary group) and folders;
- explicit clears and deletes;
- receipts and frozen batches;
- conflicts and variants;
- blobs;
- inventory, reconcile and export.

The phase is done when the simulator and reference model (§17.2) and the three acceptance scripts (§17.3) pass. It also retires OpenWhispr's dead sync methods along with their last readers.

**Phase 1: your own Supabase.**
- Access-token setup first, since it needs no Corvo infrastructure; then OAuth with the exchange function.
- The setup state machine and discovery.
- Pairing and device removal.
- Outside verification and backend care.
- Settings → Sync, the safety view and the status dot.

The phase is measured with a fresh user and a second Mac, counting the decisions made, the active time and the waiting time.

**Phase 2: the rest of the small library.** Dictation history (on by default, with three ways off), dictionary, snippets and templates. Also the library policy and Realtime nudges.

**Phase 3: Samma Cloud and moves.**
- The Cloud project, with email codes, consent, the enrollment switch, load alerts and deletion.
- Verified moves in both directions.
- **Meeting transcripts** as editions, once segment ids are kept end to end.

**Phase 4: chats and files.**
- Chats and messages, after a privacy contract:
  - messages are accepted only from eligible conversations;
  - a privacy revision withdraws a conversation and its forks everywhere;
  - the fork's existing device-only rules still apply.
- Attachments and tutorial images in Storage.

**Later**:
- Yjs bodies, if variants turn out to be common.
- End-to-end encryption.
- Typed preference sync.
- Purging tombstones, with a floor.
- An operator guide for self-hosted Supabase.

---

## 17. Testing

### 17.1 The database

These tests run in CI against a local Supabase:
- **Function outcomes.** Every function's outcomes: applied, equivalent, conflict, rejected, a duplicate batch, a stale batch, the wrong epoch.
- **Permissions.** Tested as `anon`, as two different devices, as a removed device and as a device of another library, through REST, GraphQL and every RPC.
- **The hook,** with and without invites.
- **Migrations.** From every version, with two runners racing and a reply lost after commit.

### 17.2 The protocol: deterministic simulation

- **The setup.** Each simulated Mac runs real SQLite and the real engine. Real Postgres runs with **two or more independent connections**.
- **The scheduler.** It controls request delivery, transaction start and commit, editor saves, clock jumps, crashes and reopens. Seeded delays alone don't make Postgres scheduling deterministic, so the schedule drives each of these points explicitly.
- **The reference model.** A separate model records every authored intent and every acknowledgement.
- **The checks.** After each schedule, the simulation syncs until quiet and asserts:
  - every replica is equal;
  - **every acknowledged edit is present**, in the primary, in a variant, or overwritten later on purpose;
  - no row left a Mac without its membership;
  - every cursor covers data that is committed or durably deferred;
  - quiet is actually reached.

  A run where every replica converges to an empty library must fail.
- **When it runs.** A short fixed set of adversarial schedules runs on every PR, and long random runs run nightly. The matrix includes the newest two app versions and a cloned installation.
- **Permanent regression cases from OpenWhispr.** An edit during the first create (#3078), a deliberate clear followed by Undo (#2604), and repeated full pulls (#3564).

### 17.3 Acceptance scripts

1. Lose the acknowledgement of a create, then edit again, receive another Mac's change, crash, retry, clear and Undo. Check every committed byte and the last sentence the UI saved.
2. Expire a cursor in the middle of a page and recover. Then restore to an empty Mac, once from the library and once from an export.
3. Freeze a move with one Mac offline and the destination unavailable, resume it, and compare digests.

After those, do one live run of OAuth setup and one of access-token setup, each with a fresh Supabase account, and add a second Mac by pairing.

### 17.4 Setup

Run the state machine against a fake Management API that crashes after every step and fails every call once, including a lost reply to project creation. The result must be exactly one project and one library, and never a project left unlocked.

---

## 18. Supabase facts

These were checked on 2026-12-10 against the Management API spec (`api.supabase.com/api/v1-json`), its OAuth discovery document, Supabase's documentation, and the `supabase/auth` and `supabase/realtime` source.

### Verified

| Fact | Used in |
|---|---|
| OAuth authorize, token and revoke endpoints exist, and PKCE is supported. **The token endpoint requires `client_secret`**, and so does revoke | §10.4 |
| Scope names, including `auth:read`. A project-scoped grant excludes projects created later | §10.2 |
| `POST /v1/projects` takes `name`, `organization_slug`, `db_pass`, `region_selection` (smartGroup) and `db_sql` up to 1 KB. A region recommendations endpoint exists. The plan follows the organization, and `GET /v1/organizations/{slug}` reports it | §10.5 |
| Status values (`ACTIVE_HEALTHY`, `INACTIVE`, `INIT_FAILED` and others). The restore endpoint can return 402 | §10.3 |
| `PATCH /v1/projects/{ref}/database/password` exists | §10.1 |
| The SQL endpoint `POST /v1/projects/{ref}/database/query` exists (beta) | §14 |
| The auth config has fields for sign-ups, anonymous users, token rotation, SMTP and rate limits | §10.5, §13 |
| **Anonymous sign-ins are refused when sign-ups are disabled.** The **before-user-created hook** receives the new user with its metadata and can reject the sign-up (Supabase Auth source: `internal/api/anonymous.go`, `internal/api/hooks.go`) | §7.3 |
| `generate_link` returns `hashed_token` without sending email (unused in v2, kept as a fallback) | §19 |
| The Free plan: 500 MB database, 1 GB storage, 50 MB files, two active free projects per person, a pause after 7 days of low activity, HTTP 540 while paused, restorable for a year | §3.3, §10.3 |
| Since May 2026, new tables aren't granted to API roles automatically | §7.1 |
| Built-in email reaches team members only, two messages an hour | §13 |
| `realtime.send(payload, event, topic, private)` exists, private-channel policies live on `realtime.messages`, and public and private channels with the same topic are separate | §8.8 |
| Secret keys are refused from browser user agents, and new projects have no legacy keys | §10.1 |
| Personal access tokens can be scoped | §3.5 |
| The Management API allows 120 requests per minute per endpoint | §10.5 |

### Still to confirm, each with a fallback

| # | Question | Fallback |
|---|---|---|
| 1 | On 2026-12-11 the dev project accepted the hook and rejected an uninvited anonymous signup with HTTP 403 and `samma:invite_required`. The organization-plan endpoint returned 403 to the dev token. Supabase lists this hook on Free and Pro in its [Auth Hooks plan table](https://supabase.com/docs/guides/auth/auth-hooks). | Without the hook, anonymous users can be created but never become devices (§7.3). Add a cleanup that deletes unredeemed users older than an hour. |
| 2 | Does Supabase accept a loopback redirect on any port for a registered OAuth app? | The static forwarding page. |
| 3 | Does the approval page warn that the app is unverified? | Apply early for Supabase's partner listing. The access-token path isn't affected. |
| 4 | Verified on the dev project on 2026-12-11. With schema usage, hook execution, column-level invite reads and a SELECT policy, the hook admitted an invited anonymous user. Two sessions redeemed separate invites into the same library. Removing the second device made its next hello fail. | No cleanup fallback was needed on this project. |
| 5 | How long does a restore take? | The copy says "a minute or two" until it's measured. |
| 6 | Does Supabase offer dynamic client registration to third parties? | Keep the exchange function. |

---

## 19. Alternatives considered

| Alternative | Why not |
|---|---|
| v1's design: one shared owner user per own project, created with the secret key, with Macs enrolled through `generate_link` | Every Mac shared one identity, so removing a Mac depended on bookkeeping of sessions. Any Mac holding a management grant could mint itself a new session. It also required reading the secret key. It's kept as the fallback if anonymous sign-ins or the hook turn out to be unusable. |
| Embedding the OAuth client secret in the app | Anyone could extract the secret and show a convincing fake "Samma" on Supabase's approval page. |
| Supabase's tracked-migrations API | Samma Cloud, and any future self-hosted install, need the same ledger. The API would also mix Samma's migrations into the history of the user's own project. |
| Installing into an existing project | It changes auth and Realtime behaviour for the whole project, and inherits someone else's policies and quota. |
| A Postgres sequence as the cursor | Sequence values become visible at commit time, out of order, so a reader could skip a late commit for good. A per-library counter under a row lock avoids this. |
| v1's idempotency, which remembered only the last op per row | It fails when a reply is lost and another Mac then writes to the same row. |
| Google Sheets or Drive as the backend | A Sheets cell holds at most 50,000 characters, too few for transcripts, and neither service offers conditional writes. |

---

## 20. What changed after review

The independent review (Astra 6.2, `docs/plans/supabase-sync-review-astra.md`) found six blocking issues (P0) and several others. Here is each finding and its fix:

| Review finding | Fix in v2 |
|---|---|
| **P0-1.** The moved marker covered the whole instance, so a move would redirect every Samma Cloud user. The old backend could also acknowledge writes after the copy | A per-library identity, epoch and state; moves frozen at a cutoff and verified by digest (§5, §12.2) |
| **P0-2.** Connecting or switching accounts could upload another library's local data | Local membership per library, sealed bindings, and imports only on purpose, with counts (§6.3, §12.3) |
| **P0-3.** Idempotency that remembered only the last op per row, and late acknowledgements, both lose edits | Frozen numbered batches, receipts per writer, and acknowledgements that check the generation (§8.2–§8.4) |
| **P0-4.** A single `base_seq` per row allowed blind overwrites, and `partial` results were unsafe | Expected revisions per field, a lifecycle revision, items applied all or nothing, and explicit create semantics (§8.3) |
| **P0-5.** Removing a Mac didn't stop it, every Mac held management credentials, and the definer and invoker permission models contradicted each other | A Supabase user per Mac, an active-device check on every call, sign-ups gated by invites, management authority only on an opted-in Mac, and `security definer` functions owned by a role that owns no tables, with no client table privileges (§7, §10.1) |
| **P0-6.** Device-only chats need a privacy transition | Chats deferred to phase 4, behind a privacy contract (§16) |
| **P1-7.** The floor for purging tombstones, and the boundaries of reconcile | No purging in v1; pulls as a single statement; immutable inventories; detecting server regression (§8.6, §12.1) |
| **P1-8.** "Edit wins" and "this Mac keeps its version" led Macs to diverge | The committed version stays primary everywhere; variants have stable ids; a delete stands and the edit becomes a recovered variant (§9.5) |
| **P1-9.** A message can't be stored before its conversation; folder cycles and names; the order of chat messages | An inbox for missing parents; folder graph checks on the server; a canonical message order (§6.2, §8.6, §9.4) |
| **P1-10.** Setup could create duplicate or billable projects | A Free-plan check, an install intent and marker in `db_sql`, recovery from a lost reply, and no installs into existing projects (§10.5) |
| **P1-11.** Transcript segment ids aren't stable, and a large transcript could stall a pull | Transcript editions, blobs fetched separately, and stable segment ids as a phase-3 prerequisite (§9.7, §11.1) |
| **P1-12.** Triggers turn housekeeping into deletions | An origin-aware journal, local eviction kept apart from deletion, and ids namespaced by library (§8.1, §5) |
| Synced notes could start AI reports on other Macs | Events tagged with their origin, and no work started from remote data (§8.9) |
| Attachments could be missing without the user knowing | An asset manifest and honest UI now; Storage in phase 4 (§11.2) |
| Cuts: shared projects, the manual consumer path, four stored secrets, per-Mac filters | All cut (§1, §10.1, §11.3) |

The owner decided two of the review's recommendations differently. Dictation history **syncs by default**, with three ways off including the line on the first-sync screen. Samma Cloud is **free**, rather than an invitation-only beta.

---

## 21. Decisions

### Made by the owner (2026-12-10)

1. Corvo Labs uses Samma Cloud data only to run sync. No analytics, no training, no selling, no sharing.
2. Samma Cloud is free. If traffic ever justifies a paid tier, existing users get a grace period and new enrollments close.
3. Dictation history syncs by default, with easy ways to turn it off.
4. **Browser sign-in goes through Corvo's token-exchange function** (§10.4), with the disclosure on Screen 1. Pasting an access token stays available as the path that avoids Corvo entirely.
5. **Backend care is offered as "Yes (recommended)"** on the first Mac (§3.3). Without it, each wake or upgrade is a one-click prompt.
6. **Samma Cloud runs in one region, US East** (§13), named on the consent screen.

### Made by the owner (2026-12-11)

7. **Samma Cloud stays on Supabase's Free plan** (§13) and lives with its limits, since the service is free. If Samma charges later, the backend moves to a paid plan.
8. **Samma Cloud's sign-in codes go through Resend** (§13).
9. **Own-Supabase setup keeps one organization-wide approval for now** (§10.2). Dropping "All projects, including future ones" would need the user to create the project themselves, since a grant limited to specific projects can't create one; that's deferred. Instead, Samma shows a plain-language preview of Supabase's permission screen before the browser opens (§3.3), and Samma Cloud is prioritized ahead of phase 2.

### Still open

None. Phase 0 first confirms §18's open item 1 (the before-user-created hook on the Free plan and its config names).
