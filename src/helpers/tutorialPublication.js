const fs = require("node:fs");
const path = require("node:path");
const { TutorialPackages, imageRefs, parseRef, exists } = require("./tutorialPackages");
const { fail, isId, syncDir, positive, exact, TutorialError } = require("./tutorialDraftStorage");

class TutorialPublication {
  constructor({ database, drafts, mirror, noteAdded, readAttachment }) {
    this.db = database;
    this.pending = new Set();
    this.drafts = drafts;
    this.packages = new TutorialPackages(
      path.join(path.dirname(drafts.storage.root), "tutorial-exports")
    );
    this.mirror = mirror;
    this.noteAdded = noteAdded;
    this.readAttachment = readAttachment;
  }

  async publish(ctx) {
    const { id, ownerAccountId } = ctx.manifest;
    const lookup = () => this.db.lookupTutorialPublication(id, ownerAccountId);
    ctx.assertCurrent();
    const first = lookup();
    if (!["absent", "live"].includes(first.state)) fail("note_deleted", "save");
    let inventory;
    try {
      inventory =
        first.state === "absent" ? await this.packages.stage(ctx) : this.packages.verify(id);
    } catch (error) {
      if (error instanceof TutorialError) throw error;
      fail("export_failed", "export");
    }
    await ctx.waitForOwner();
    ctx.assertCurrent();
    let noteId = first.noteId;
    if (first.state === "absent") {
      const transcript = ctx.output?.transcriptText || ctx.transcript?.text;
      if (typeof transcript !== "string" || !transcript.trim()) fail("input_missing", "save");
      const { inserted, note } = this.db.commitTutorialNote(
        ctx.manifest,
        ctx.output.markdown,
        transcript
      );
      noteId = note.id;
      if (inserted) this.noteAdded(note);
      this.drafts.changed();
    }
    const guard = () => {
      ctx.assertCurrent();
      const current = lookup();
      if (current.state !== "live" || current.noteId !== noteId) fail("note_deleted", "save");
    };
    guard();
    try {
      await this.mirror().publishTutorialChecked(noteId, guard, ctx.waitForOwner);
    } catch (error) {
      guard();
      if (error instanceof TutorialError) throw error;
      fail("export_failed", "export");
    }
    await ctx.waitForOwner();
    guard();
    return { noteId, resultKind: inventory.resultKind };
  }

  hasVerifiedPackage(manifest, output) {
    try {
      return !!this.packages.verify(manifest.id, output);
    } catch {
      return false;
    }
  }

  scopedNote(noteId, owner) {
    if (
      !positive(noteId) ||
      owner === undefined ||
      owner !== this.drafts.getOwner() ||
      owner !== this.db.activeAccountId ||
      this.drafts.isPaused(owner)
    )
      return null;
    const note = this.db.getNote(noteId);
    return note?.note_type === "tutorial" && !note.deleted_at ? note : null;
  }

  getTutorialAssets(candidate) {
    if (candidate?.note_type !== "tutorial") return [];
    const owner = this.db.activeAccountId;
    const ids = new Set(this.db.tutorialPackageIds(candidate.id, owner));
    // A shared note can be visible here while its local package belongs to
    // another account. Only a complete inventory can retire existing PNGs.
    if (this.db.hasOtherTutorialOwner(candidate.id, owner)) fail("export_failed", "export");
    if (!ids.size) return [];
    const note = this.scopedNote(candidate.id, owner);
    // A temporarily unavailable account must not look like a saved edit
    // that removed every image from a bound note.
    if (!note) fail("export_failed", "export");
    const inventories = new Map(),
      assets = [];
    for (const ref of new Set(imageRefs(note.enhanced_content || note.content || ""))) {
      const parsed = parseRef(ref);
      if (!parsed || !ids.has(parsed.id)) continue;
      if (!inventories.has(parsed.id)) inventories.set(parsed.id, this.packages.receipt(parsed.id));
      assets.push(this.packages.image(parsed.id, parsed.file, inventories.get(parsed.id)));
    }
    return assets;
  }

  readImage(request) {
    try {
      if (
        !exact(request, ["noteId", "fileName"]) ||
        !positive(request.noteId) ||
        !parseRef(request.fileName)
      )
        return { success: false, code: "invalid_request" };
      const owner = this.drafts.getOwner();
      const note = this.scopedNote(request.noteId, owner);
      const { id, file } = parseRef(request.fileName);
      if (
        !note ||
        !imageRefs(note.enhanced_content || note.content || "").includes(request.fileName)
      )
        return { success: false, code: "not_found" };
      if (this.db.tutorialPackageIds(note.id, owner).includes(id)) {
        try {
          const { bytes } = this.packages.image(id, file, this.packages.receipt(id));
          return { success: true, bytes };
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      if (!this.readAttachment || this.db.hasOtherTutorialOwner(note.id, owner))
        return { success: false, code: "not_found" };
      return this.readSyncedImage(note, owner, request.fileName);
    } catch {
      return { success: false, code: "not_found" };
    }
  }

  async readSyncedImage(note, owner, ref) {
    try {
      const bytes = await this.readAttachment(note, ref);
      // Download can outlive an edit, deletion, identity change or account switch.
      const current = this.scopedNote(note.id, owner);
      if (
        !current ||
        current.client_note_id !== note.client_note_id ||
        this.db.hasOtherTutorialOwner(note.id, owner) ||
        !imageRefs(current.enhanced_content || current.content || "").includes(ref)
      )
        return { success: false, code: "not_found" };
      return bytes
        ? { success: true, bytes }
        : { success: false, code: "not_found", imageMissing: true };
    } catch {
      return { success: false, code: "not_found" };
    }
  }

  resolveExport(noteId, owner) {
    const note = this.scopedNote(noteId, owner);
    if (!note) return null;
    const ids = this.db.tutorialPackageIds(note.id, owner);
    if (!ids.length) return null;
    const first = imageRefs(note.enhanced_content || note.content || "")
      .map((ref) => parseRef(ref)?.id)
      .find((id) => ids.includes(id));
    const id = first || ids[0];
    // A committed note can be opened while its requested mirror is pending.
    // The generated snapshot action becomes available on completion/discard.
    try {
      const m = this.drafts.storage.manifest(id);
      if (!["completed", "discarded"].includes(m.phase)) return null;
    } catch (error) {
      if (error.code !== "ENOENT") return null;
    }
    this.packages.verify(id);
    return id;
  }

  discardUnpublished(id, owner, guard) {
    guard();
    if (this.db.lookupTutorialPublication(id, owner).state !== "absent") return;
    // An imported/older row could already hold the initial insertion key.
    if (!this.db.db.prepare("SELECT 1 FROM notes WHERE client_note_id = ?").get(id))
      this.packages.remove(id);
  }

  reconcile() {
    if (!this.db.tutorialDatabaseReady || !this.db.db?.open) return;
    let rows;
    try {
      rows = this.db.db
        .prepare(
          `SELECT p.draft_id FROM tutorial_publications p
      LEFT JOIN notes n ON n.id = p.note_id WHERE n.id IS NULL`
        )
        .all();
    } catch {
      this.drafts.diagnose(null, "cleanup_pending");
      return;
    }
    for (const { draft_id: id } of rows) {
      if (!isId(id) || this.drafts.operations.has(id)) continue;
      try {
        this.packages.remove(id);
        // Even a malformed pending draft must not become insertable later.
        const storage = this.drafts.storage;
        if (exists(storage.root) && exists(path.join(storage.rootDir(), id))) continue;
        this.db.db
          .prepare(
            "DELETE FROM tutorial_publications WHERE draft_id = ? AND NOT EXISTS (SELECT 1 FROM notes WHERE id = tutorial_publications.note_id)"
          )
          .run(id);
      } catch {
        this.drafts.diagnose(id, "cleanup_pending");
      }
    }
  }

  // Called after the DB is initialized, before admitting IPC. Failed erasures
  // remain journaled and fence off the affected scope until a retry succeeds.
  start() {
    if (this.db.tutorialDatabaseReady !== true) return;
    this.recoverErases();
    this.reconcile();
    this.db.observeTutorialNoteChanges(() => {
      if (this.scheduled) return;
      this.scheduled = setImmediate(() => {
        this.scheduled = null;
        this.reconcile();
        this.drafts.changed();
      });
    });
  }

  collectAccountDraftIds(owner) {
    const ids = this.db.db
      .prepare("SELECT draft_id FROM tutorial_publications WHERE owner_account_id = ?")
      .pluck()
      .all(owner);
    const storage = this.drafts.storage;
    for (const id of storage.ids()) {
      const binding = this.db.tutorialBinding(id);
      if (!binding && storage.recordedOwner(id) === owner) ids.push(id);
    }
    return [...new Set(ids)];
  }

  commitAccountErase(owner, deleteRows) {
    if (!owner || owner !== this.db.activeAccountId) throw Error("Account scope changed");
    const result = this.db.db
      .transaction(() => {
        const prior = this.db.db
          .prepare("SELECT draft_ids FROM tutorial_pending_erases WHERE owner_account_id = ?")
          .get(owner);
        const ids = new Set([
          ...JSON.parse(prior?.draft_ids ?? "[]"),
          ...this.collectAccountDraftIds(owner),
        ]);
        this.db.db
          .prepare(
            "INSERT INTO tutorial_pending_erases(owner_account_id, draft_ids) VALUES (?,?) ON CONFLICT(owner_account_id) DO UPDATE SET draft_ids = excluded.draft_ids"
          )
          .run(owner, JSON.stringify([...ids]));
        return deleteRows();
      })
      .immediate();
    this.pending.add(owner);
    return result;
  }

  unavailable(owner) {
    return (
      this.db.tutorialDatabaseReady !== true ||
      !this.db.db?.open ||
      this.resetting ||
      this.pending.has("") ||
      this.pending.has(owner)
    );
  }

  markReset() {
    this.db.db.prepare("INSERT OR IGNORE INTO tutorial_pending_erases VALUES ('','[]')").run();
    this.pending.add("");
  }

  finishErase(owner) {
    const sql = this.db.db;
    const erase = sql
      .prepare("SELECT draft_ids FROM tutorial_pending_erases WHERE owner_account_id = ?")
      .get(owner);
    if (!erase) return;
    const storage = this.drafts.storage;
    if (owner === "") {
      for (const root of [this.packages.root, storage.root]) {
        fs.rmSync(root, { recursive: true, force: true });
        syncDir(path.dirname(root));
      }
    } else {
      for (const id of JSON.parse(erase.draft_ids)) {
        if (!isId(id)) throw Error("Invalid tutorial erase record");
        const binding = this.db.tutorialBinding(id);
        if (binding && binding.owner_account_id !== owner) continue;
        this.packages.remove(id, { erase: true });
        if (exists(storage.root)) {
          storage.remove(id);
          // A guest note claimed since completion can have guest-tagged
          // retired staging left over from an interrupted unlink.
          if (storage.hasRetired(id, null)) storage.finishRetired(id, null);
        }
      }
      storage.recoverRetired(owner);
    }
    sql.transaction(() => {
      if (owner === "") {
        sql.exec("DELETE FROM tutorial_publications; DELETE FROM tutorial_pending_erases");
      } else {
        sql
          .prepare(
            "DELETE FROM tutorial_publications WHERE owner_account_id = ? AND draft_id IN (SELECT value FROM json_each(?))"
          )
          .run(owner, erase.draft_ids);
        sql.prepare("DELETE FROM tutorial_pending_erases WHERE owner_account_id = ?").run(owner);
      }
    })();
    if (owner === "") this.pending.clear();
    else this.pending.delete(owner);
  }

  recoverErases() {
    for (const { owner_account_id: owner } of this.db.db
      .prepare("SELECT owner_account_id FROM tutorial_pending_erases ORDER BY owner_account_id")
      .all()) {
      this.pending.add(owner);
      try {
        this.finishErase(owner);
        if (owner === "") break;
      } catch {
        this.drafts.diagnose(null, "erase_pending");
      }
    }
  }
}
module.exports = { TutorialPublication };
