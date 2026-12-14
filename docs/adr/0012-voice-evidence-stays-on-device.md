# Voice evidence stays on the device

An embedding of one diarized segment is voice evidence. It is captured while the audio file, or the provider's segments, still exist, and before any speaker-cap fold, so a folded cluster is not stored as one person. Every segment of at least 1.5 seconds is stored. The cluster centroid still uses only that cluster's three longest such segments. The row's key is a client UUID. It stores the note, the capture session, the cluster id at capture (an attribute, not the key), the embedding, and the embedding version. It stores no audio.

`start_ms` and `end_ms` are the embedded window, not the full diarized segment. The embedder reads at most the last 8 seconds of the segment, and the stored start is that window's start. On a meeting, those audio-file offsets then pass through the meeting capture clock (`src/helpers/meetingCaptureClock.js`, `elapsedMs`): compact file time becomes elapsed capture time, including pauses the file does not contain. `anchor_ms` is the epoch milliseconds of that timeline's zero (`captureClock.firstSampleAt`, otherwise the session's `audioStartedAt` when that value is itself epoch milliseconds). Transcript lines are stored as seconds from the same zero, so after the audio is gone a line overlaps evidence by comparing `timestamp * 1000` with `start_ms` and `end_ms`. `source` is `mic`, `system`, or `upload`. An upload has no capture clock: `anchor_ms` is null, `source` is `upload`, and start and end are milliseconds from the start of the file, which is the clock upload transcript timestamps already use. A file upload embeds whenever the speaker model is on the device.

Evidence is device-local. It is not a sync entity, and format-1 transcript payloads drop embedding and evidence fields.

A transcript line uses the evidence segments that cover at least half of that line.

A soft-deleted note's evidence drops out of matching at once and stays on the device until the note tombstone is purged, so an undelete still has it. Purging the tombstone deletes the evidence. Copying a note to another space, and a rescue copy of a vanished recording, do not copy evidence. A later capture can run again only while the audio is still there.

The sample ledger (#76) is what trains from these rows. This record does not train anyone by itself.
