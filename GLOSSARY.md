# Meeting Speaker Identity

How Samma decides who spoke in a meeting note: people, their voices, and the calendar invites that may undercount them.

## Language

**Person**:
An individual who can speak in a meeting and be named on transcript lines. A person may have a voice and an optional display name. Two people may share an email and the same display name.
_Avoid_: Speaker profile (implementation), contact (ambiguous with invite), attendee (calendar-only)

**Invite contact**:
A roster entry from a calendar invite or a manual participant list, identified by email. It is how someone was invited or how to reach them, not proof that exactly one person is present. A meeting room is an invite contact that can hold links to people and never becomes a person.
_Avoid_: Attendee-as-person, email identity, participant (when meaning the speaking individual)

**Voice**:
A distinct speaking presence heard in a meeting (a diarization cluster). One voice belongs to at most one person at a time. One invite contact may cover several voices when people share an address or a room.
_Avoid_: Speaker id (implementation), track, channel

**Invite undercount**:
When more voices are heard than there are non-room invite contacts besides the note taker — a household on one email, a conference room, or a guest who was not on the invite. It raises a light cue and the live floor for held candidates. An explicit stepper count stays exact.
_Avoid_: Missing attendees (implies a roster edit only), phantom speakers (implies a false detection)

**Correction**:
A user assignment of transcript lines to a person — the whole voice on the note, or only selected lines — applied as one command. When voice evidence exists, it adds samples for the chosen person and retires what those lines taught anyone else (unlearn-by-retirement), plus an optional “not this person” veto. It never pushes another person’s voice away. Correction-sweep moves never train. One-to-one auto-label may write provisional samples that count only after an explicit user corroboration (accepting a label, or a correction). Auto-matches and sweeps never corroborate.
_Avoid_: Remap, relabel (implementation), weaken (misleading), edit (too broad)

**Correction sweep**:
After a line-level correction, a pass that re-scores other unlocked lines on the same note against the updated voice. A high-confidence match needs a measured lead over the line’s current voice before it moves; a medium match is offered. Auto-moves and bulk applies are undoable for a short window and never write voice samples. The sweep does not assume every line under a shared invite contact belongs to the corrected person.
_Avoid_: Retroactive mapping (implementation), auto-label (one-to-one only)

**Voice evidence**:
A device-local embedding of one diarized segment, keyed by a client UUID, kept so a later correction can train from that stretch. It is not synced, not copied with a note, and not audio. A soft-deleted note's evidence is ignored until the note returns or its tombstone is purged.
_Avoid_: Voice sample (a sample is what the ledger attributes to a person), audio clip

**Voice sample**:
One embedding attributed to a person from a specific stretch of meeting audio (or a reduced-weight fallback), with provenance saying why it counts. A person’s match prototype is derived only from their live samples in the current embedding version. Samples stay on the device unless the user opts in, and that opt-in is off.
_Avoid_: Speaker profile centroid (legacy), fingerprint (vague)
