# OpenWhispr sync retirement

The OpenWhispr upload and pull queues have been retired on `feat/sync-phase0`. The six renderer services for conversations, dictionaries, folders, skills, snippets and transcriptions were removed in the previous pass (598 lines). `SyncService` and `standInOwnershipCheck.ts` were already absent. The initial retirement removed 105 preload exports, their 105 main-process IPC channels and 114 SQLite methods.

The shipped build sets `VITE_SAMMA_API_URL` to an empty string. Removals were decided by tracing source readers, including property names used through aliases and destructuring, main-process invocations, messages to windows, the CLI bridge, and the phase-0 engine and tests. The original `SyncService` also identified the account and default-Private lookup bridges. Each method called by a retiring handler was followed through its database helpers. Local writes, migrations and direct phase-0 test calls count as readers. This preserves the storage layout of existing installations, including pending columns, tombstones, journal triggers, per-account cursors and parked deletes.

## Retained callers

| Surface | Caller and behavior |
| --- | --- |
| `mergeDuplicateCloudNotes` and transcription duplicate repair | Database initialization repairs rows from older installations. `main.js` also uses `getNoteByCloudId` to open an existing note from a link and calls `ensureAccountDefaultFolders` during startup. |
| `getNoteForCloudRow` and `NotesService.search` | Chat registers `searchNotesTool.ts` through `createToolRegistry`. With sign-in, Backup enabled and cloud search allowed, it looks up a local copy of a remote result. The verified account generation guards the request. The local tool also uses `getNoteByClientId` through `services/tools/utils.ts`. |
| `keepDeletedNoteTranscript`, `_hardDeleteNote`, `hardDeleteConversation`, `restoreFolderAfterDeniedDelete` | `meetingRecordingStore.ts` rescues a transcript. Local note and chat deletion use the two hard-delete helpers. `purgeSpace` rolls back a pending folder deletion before purging the space. |
| `upsertFolderFromCloud`, `acknowledgeFolderCreate`, `forkFolderIdentity`, `resolveStandInOwnership` | `test/sync/client/engine.test.js` calls the database directly to verify adoption, identity, ownership and journal behavior. Their renderer bridges were retired. The database also retains `getDefaultPrivateSpaceId` for these tests and private-space placement, and `hasOtherAccountRows` for `claimLegacyRowsOfOnlyAccount` and device-note visibility. |
| Local Insights | `useGitHubStarNudge.ts` and `useToneStylePrompt.ts` subscribe to `onAnalyticsChanged` and read `getAnalyticsSummary`. Both used the local-only subscription. The remote summary, pending-erasure and upload functions had no runtime callers. Local recording, counting, clearing and account isolation remain in use. |
| Local dictionaries and skills | `chatTurnEngine.ts` reads the saved shared vocabulary with `getSharedDictionary`. `settingsStore.ts` publishes prompt and hotword hints with `setSharedDictionaryHints`. Local skill editing and discovery still use `skillLibrary.js`. |
| Other account and cloud consumers | `cloudApi.ts` serves note search, API keys, feedback and onboarding. `orukeetCloudSession.js` uses the main-process auth fence. Local account visibility, scoped writes, row repair, and CLI database operations have independent callers. |

### Follow-up retirement

- Removed the unused skill backup import/export, their SQLite helpers, note-create acknowledgements, conflict registry, editor Keep/Refresh controls and conflict-write IPC. The database's legacy note upsert still exercises identity protection in the phase-0 client and simulator.
- Removed the orphaned `sync-event` subscriptions, preload bridge and toast component. `space-synced` still has emitters in `ipcHandlers.js`. `note-synced` and `folder-synced` have none; their listeners (`preload.js`, `noteStore.ts`, `meetingRecordingStore.ts`) stay for phase 1, which must emit them when the engine pulls notes and folders, or the renderer won't refresh.
- Chat still invokes scoped note search when enabled. Its local lookup checks the placement of matching rows before the tool returns a result. The note service now exposes search alone.
- Existing cursor and parked-delete values have no storage cleanup in this change. A generic conversation-ID scope query (`getConversationIdsInScope`) had no call site in either worktree state and no dependency on the retired cloud queues.

## Test coverage

In the initial retirement, 782 registered cases became 611 (171 removed, including parameterized cases). Mixed tests now seed rows in the state an older installation could have saved. They exercise live local edits, deletion and tombstoning, ownership, file mirroring, conversation ordering, skill state, shared dictionary reads, and analytics through the current API. The shared dictionary tests also cover the hides index and explicitly re-adding a previously shared personal word.

The removed guard, remote-summary recovery, queue selection, upload acknowledgment and cloud-import cases tested retired entry points. The following mixed scenarios lost their cloud-specific cases because their triggers no longer exist:

| Test file | Removed scenario |
| --- | --- |
| `accountOwnershipDatabase.test.js` | Applying a *remote hard folder deletion* while another account has live or tombstoned notes in it. Local folder deletion and ownership remain covered. |
| `subfolderIpc.test.js` and `noteFilesIpc.test.js` | Handling a pulled folder deletion or revocation alongside files and subfolder notes, including keeping user-edited files and migrating unchanged legacy files through those channels. Local deletion and file mirroring remain covered. |
| `spacesDatabase.test.js` | Remote confirmation of folder deletion, unfiling notes with a pending folder link, cross-account preservation on pulled deletes, and deleting a draft after remote relocation. Local moves, purge, rollback, adoption and reopen still have coverage. |
| `containerConversationsDatabase.test.js` and `agentConversationForkDatabase.test.js` | Chat retirement and relocation after a remote folder change, cloud adoption and pending fork conflict handling. Local deletion, message ordering and fork ownership use saved-row fixtures. |

Lint, typecheck and the renderer build passed. Under Electron, the phase-0 suite passed 239/239 and the simulator passed 80/80 runs from seed 1138. The full suite ran 14,295 tests: 14,248 passed, 40 failed, 4 were cancelled and 3 were skipped. The failure report named only known files: `clipboardRestore`, `llamaServerBinaryPaths`, `localModelPolicyDownload`, `macosPasteRead`, `tinfoilCancellation`, `transcriptionModelDownloadStatus`, `updaterFeed` and `whisperVadModelPath`.

## Removed preload exports and IPC channels

The matching Electron API declarations and test bridge entries were removed. Of the handlers, 95 were registered in `ipcHandlers.js` and 10 in `skillsIpc.js`. The last caller of `cloudSyncGuards.js` was a retired database method.

| Preload export | Main-process channel |
| --- | --- |
| `getPendingAnalyticsEvents` | `analytics-get-pending` |
| `markAnalyticsEventsSynced` | `analytics-mark-synced` |
| `getPendingAnalyticsDeletes` | `analytics-get-pending-deletes` |
| `hardDeleteAnalyticsEvents` | `analytics-hard-delete` |
| `getPendingAnalyticsClear` | `analytics-get-pending-clear` |
| `completeAnalyticsClear` | `analytics-complete-clear` |
| `countUnclaimedAnalyticsEvents` | `analytics-count-unclaimed` |
| `countAnalyticsEventsAwaitingUpload` | `analytics-count-awaiting-upload` |
| `claimAnonymousAnalyticsEvents` | `analytics-claim-anonymous` |
| `getPendingSkills` | `skills-get-pending` |
| `getPendingSkillDeletes` | `skills-get-pending-deletes` |
| `exportSkillForCloud` | `skills-export-for-cloud` |
| `getSkillForCloudMerge` | `skills-get-for-cloud-merge` |
| `applySkillFromCloud` | `skills-apply-from-cloud` |
| `markSkillSynced` | `skills-mark-synced` |
| `hardDeleteSkill` | `skills-hard-delete` |
| `queueSkillCloudDelete` | `skills-queue-cloud-delete` |
| `clearSkillCloudId` | `skills-clear-cloud-id` |
| `broadcastSkillsUpdated` | `skills-broadcast-updated` |
| `updateNoteCloudId` | `db-update-note-cloud-id` |
| `getStandInOwnershipCandidates` | `db-get-stand-in-ownership-candidates` |
| `resolveStandInOwnership` | `db-resolve-stand-in-ownership` |
| `upsertSpaceFromCloud` | `db-upsert-space-from-cloud` |
| `setSpaceSyncStatus` | `db-set-space-sync-status` |
| `emitSyncEvent` | `broadcast-sync-event` |
| `updateAgentConversationCloudId` | `db-update-agent-conversation-cloud-id` |
| `getPendingNotes` | `db-get-pending-notes` |
| `getPendingNoteDeletes` | `db-get-pending-note-deletes` |
| `renewNoteCloudIdentity` | `db-renew-note-cloud-identity` |
| `getPrivatePlacementBackupCandidates` | `db-get-private-placement-backup-candidates` |
| `getPrivatePlacementBackupRows` | `db-get-private-placement-backup-rows` |
| `queueUnlinkedPrivateFolders` | `db-queue-unlinked-private-folders` |
| `markNoteSyncedIfUnchanged` | `db-mark-note-synced-if-unchanged` |
| `setNoteOwnerFromCloud` | `db-set-note-owner-from-cloud` |
| `countTeamNotesMissingOwner` | `db-count-team-notes-missing-owner` |
| `countNotesMissingRevision` | `db-count-notes-missing-revision` |
| `markNoteSyncError` | `db-mark-note-sync-error` |
| `restoreNoteAfterDeniedDelete` | `db-restore-note-after-denied-delete` |
| `hardDeleteNote` | `db-hard-delete-note` |
| `getPendingFolders` | `db-get-pending-folders` |
| `getFolderByClientId` | `db-get-folder-by-client-id` |
| `getFolderByCloudId` | `db-get-folder-by-cloud-id` |
| `upsertFolderFromCloud` | `db-upsert-folder-from-cloud` |
| `acknowledgeFolderCreate` | `db-acknowledge-folder-create` |
| `markFolderSyncedIfUnchanged` | `db-mark-folder-synced-if-unchanged` |
| `ensureAccountDefaultFolders` | `db-ensure-account-default-folders` |
| `getFolderIdMap` | `db-get-folder-id-map` |
| `applyCloudFolderParents` | `db-apply-cloud-folder-parents` |
| `getPendingFolderDeletes` | `db-get-pending-folder-deletes` |
| `restoreFolderAfterDeniedDelete` | `db-restore-folder-after-denied-delete` |
| `hardDeleteFolder` | `db-hard-delete-folder` |
| `relocateRevokedFolder` | `db-relocate-revoked-folder` |
| `forkFolderIdentity` | `db-fork-folder-identity` |
| `getPendingConversations` | `db-get-pending-conversations` |
| `getPendingConversationDeletes` | `db-get-pending-conversation-deletes` |
| `getConversationByClientId` | `db-get-conversation-by-client-id` |
| `claimConversationFromCloud` | `db-claim-conversation-from-cloud` |
| `upsertConversationFromCloud` | `db-upsert-conversation-from-cloud` |
| `markConversationCreateAttempted` | `db-mark-conversation-create-attempted` |
| `markConversationPending` | `db-mark-conversation-pending` |
| `getSyncedLinkedConversations` | `db-get-synced-linked-conversations` |
| `clearConversationCreateAttempted` | `db-clear-conversation-create-attempted` |
| `acknowledgeConversationCreate` | `db-acknowledge-conversation-create` |
| `markConversationSynced` | `db-mark-conversation-synced` |
| `replaceConversationClientId` | `db-replace-conversation-client-id` |
| `hardDeleteConversation` | `db-hard-delete-conversation` |
| `getPendingTranscriptions` | `db-get-pending-transcriptions` |
| `getTranscriptionByClientId` | `db-get-transcription-by-client-id` |
| `getTranscriptionByCloudId` | `db-get-transcription-by-cloud-id` |
| `upsertTranscriptionFromCloud` | `db-upsert-transcription-from-cloud` |
| `markTranscriptionSynced` | `db-mark-transcription-synced` |
| `getPendingTranscriptionDeletes` | `db-get-pending-transcription-deletes` |
| `hardDeleteTranscription` | `db-hard-delete-transcription` |
| `getPendingDictionary` | `db-get-pending-dictionary` |
| `getPendingDictionaryDeletes` | `db-get-pending-dictionary-deletes` |
| `getDictionaryByClientId` | `db-get-dictionary-by-client-id` |
| `upsertDictionaryFromCloud` | `db-upsert-dictionary-from-cloud` |
| `markDictionarySynced` | `db-mark-dictionary-synced` |
| `hardDeleteDictionary` | `db-hard-delete-dictionary` |
| `clearDictionaryCloudId` | `db-clear-dictionary-cloud-id` |
| `keepNewerDictionaryEdit` | `db-keep-newer-dictionary-edit` |
| `broadcastDictionaryUpdated` | `db-broadcast-dictionary-updated` |
| `getDictionaryEntriesByWords` | `db-get-dictionary-entries-by-words` |
| `markDictionaryWordsShared` | `db-mark-dictionary-words-shared` |
| `getMovedDictionaryWords` | `db-get-moved-dictionary-words` |
| `retireMovedDictionaryWords` | `db-retire-moved-dictionary-words` |
| `reviveRetiredDictionaryWords` | `db-revive-retired-dictionary-words` |
| `applySharedDictionaryPull` | `db-shared-dictionary-apply-pull` |
| `replaceSharedDictionary` | `db-shared-dictionary-replace` |
| `applySharedDictionaryHides` | `db-shared-dictionary-apply-hides` |
| `replaceSharedDictionaryHides` | `db-shared-dictionary-replace-hides` |
| `clearSharedDictionary` | `db-shared-dictionary-clear` |
| `pruneSharedDictionary` | `db-shared-dictionary-prune` |
| `getPendingSnippets` | `db-get-pending-snippets` |
| `getPendingSnippetDeletes` | `db-get-pending-snippet-deletes` |
| `getSnippetForCloudMerge` | `db-get-snippet-for-cloud-merge` |
| `upsertSnippetFromCloud` | `db-upsert-snippet-from-cloud` |
| `markSnippetSynced` | `db-mark-snippet-synced` |
| `hardDeleteSnippet` | `db-hard-delete-snippet` |
| `clearSnippetCloudId` | `db-clear-snippet-cloud-id` |
| `keepNewerSnippetEdit` | `db-keep-newer-snippet-edit` |
| `broadcastSnippetsUpdated` | `db-broadcast-snippets-updated` |
| `hasOtherAccountRows` | `db-has-other-account-rows` |
| `hasUnclaimedLegacyRows` | `db-has-unclaimed-legacy-rows` |
| `getDefaultPrivateSpaceId` | `get-default-private-space-id` |

## Removed database methods

- **Internal helpers** — `_claimConversationFromCloud`, `_claimUnattributedSql`, `_claimableAnalyticsSql`, `_clearCloudIdOfOwnRow`, `_conversationForCloudRow`, `_conversationMatchesSnapshot`, `_conversationWithMessageCount`, `_deleteSharedEntry`, `_keepNewerEditOverCloudDelete`, `_livePersonalRowsByLower`, `_mergeableByKeySql`, `_ownOrOnlyAccountRowSql`, `_ownedByOtherAccount`, `_removeFolderRows`, `_sharedDictionaryStatements`, `_syncRowScope`, `_unfileNotesOfPulledFolderDelete`, `_unfileNotesWithoutFolderLink`, `_upsertSharedEntry`, `_upsertSharedHide`, `_writeSharedDictionaryMeta`.
- **Analytics** — `analyticsAccountId`, `claimAnonymousAnalyticsEvents`, `completeAnalyticsClear`, `countAnalyticsEventsAwaitingUpload`, `countUnclaimedAnalyticsEvents`, `getPendingAnalyticsClear`, `getPendingAnalyticsDeletes`, `getPendingAnalyticsEvents`, `hardDeleteAnalyticsEvents`, `markAnalyticsEventsSynced`.
- **Dictionary** — `applySharedDictionaryHides`, `applySharedDictionaryPull`, `clearDictionaryCloudId`, `clearSharedDictionary`, `getDictionaryEntriesByWords`, `getDictionaryEntryByClientId`, `getMovedDictionaryWords`, `getPendingDictionary`, `getPendingDictionaryDeletes`, `hardDeleteDictionaryEntry`, `keepNewerDictionaryEdit`, `markDictionaryEntrySynced`, `markDictionaryWordsShared`, `pruneSharedDictionary`, `replaceSharedDictionary`, `replaceSharedDictionaryHides`, `retireMovedDictionaryWords`, `reviveRetiredDictionaryWords`, `upsertDictionaryFromCloud`.
- **Snippets** — `clearSnippetCloudId`, `getPendingSnippetDeletes`, `getPendingSnippets`, `getSnippetForCloudMerge`, `hardDeleteSnippet`, `keepNewerSnippetEdit`, `markSnippetSynced`, `upsertSnippetFromCloud`.
- **Skills** — `clearSkillCloudId`, `getPendingSkillDeletes`, `getPendingSkills`, `hardDeleteSkillState`, `markSkillSynced`, `queueSkillCloudDelete`.
- **Transcriptions** — `getPendingTranscriptionDeletes`, `getPendingTranscriptions`, `getTranscriptionByClientId`, `getTranscriptionByCloudId`, `hardDeleteTranscription`, `markTranscriptionSynced`, `upsertTranscriptionFromCloud`.
- **Conversations** — `acknowledgeConversationCreate`, `claimConversationFromCloud`, `clearConversationCreateAttempted`, `getConversationByClientId`, `getPendingConversationDeletes`, `getPendingConversations`, `getSyncedLinkedConversations`, `markConversationCreateAttempted`, `markConversationPending`, `markConversationSynced`, `replaceConversationClientId`, `updateAgentConversationCloudId`, `upsertConversationFromCloud`.
- **Folders** — `applyCloudFolderParents`, `getFolderByClientId`, `getFolderByCloudId`, `getFolderIdMap`, `getPendingFolderDeletes`, `getPendingFolders`, `hardDeleteFolder`, `markFolderSynced`, `markFolderSyncedIfUnchanged`, `queueUnlinkedPrivateFolders`, `relocateRevokedFolder`.
- **Spaces** — `getSpaceByCloudSpaceId`, `setSpaceSyncStatus`, `upsertSpaceFromCloud`.
- **Notes, private placement and ownership** — `hasUnclaimedLegacyRows`, `countNotesMissingRevision`, `countTeamNotesMissingOwner`, `getPendingNoteDeletes`, `getPendingNotes`, `getPrivatePlacementBackupCandidates`, `getPrivatePlacementBackupRows`, `getStandInOwnershipCandidates`, `hardDeleteNote`, `markNoteSyncError`, `markNoteSynced`, `markNoteSyncedIfUnchanged`, `renewNoteCloudIdentity`, `restoreNoteAfterDeniedDelete`, `setNoteOwnerFromCloud`, `updateNoteCloudId`.
