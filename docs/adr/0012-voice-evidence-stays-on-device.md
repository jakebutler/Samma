# Voice evidence stays on the device

An embedding of one diarized segment is voice evidence. It is captured while the audio file, or the provider's segments, still exist, and before any speaker-cap fold, so a folded cluster is not stored as one person. The row's key is a client UUID. It stores the note, the capture session, start and end in milliseconds, the cluster id at capture (an attribute, not the key), the embedding, and the embedding version. It stores no audio.

Evidence is device-local. It is not a sync entity, and format-1 transcript payloads drop embedding and evidence fields.

A transcript line uses the evidence segments that cover at least half of that line.

A soft-deleted note's evidence drops out of matching at once and stays on the device until the note tombstone is purged, so an undelete still has it. Purging the tombstone deletes the evidence. Copying a note to another space, and a rescue copy of a vanished recording, do not copy evidence. A later capture can run again only while the audio is still there.

The sample ledger (#76) is what trains from these rows. This record does not train anyone by itself.
