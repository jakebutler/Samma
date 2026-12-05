const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const originalLoad = Module._load;

Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") {
    return { app: { isReady: () => false } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

let markdownMirror;
try {
  markdownMirror = require("../../src/helpers/markdownMirror");
} finally {
  Module._load = originalLoad;
}

const { buildNotePlacements } = require("../../src/helpers/notePlacement");

// The managed layout (build spec): a meeting note mirrors under meetings/
// whenever nothing else places it, so export never leaves the managed folder.
describeMeetingPlacement();

function describeMeetingPlacement() {
  const unboundPrivate = { id: 1, kind: "private", name: "Personal", workspace_id: null };

  const placements = (extra) =>
    buildNotePlacements({
      spaces: [unboundPrivate],
      folders: [],
      workspaceNames: {},
      ...extra,
    });

  test("a meeting note with no folder lives under meetings/", () => {
    const result = placements({});
    const location = result.forNote({ folder_id: null, space_id: null, note_type: "meeting" });
    assert.deepEqual(location.segments, ["meetings"]);
  });

  test("a meeting note keeps an explicit folder the user chose", () => {
    const result = placements({
      folders: [{ id: 50, name: "Client calls", space_id: 1 }],
    });
    const location = result.forNote({ folder_id: 50, space_id: 1, note_type: "meeting" });
    assert.deepEqual(location.segments, ["Private notes", "Client calls"]);
  });

  test("a non-meeting note never lands under meetings/", () => {
    const result = placements({});
    const location = result.forNote({ folder_id: null, space_id: null, note_type: "dictation" });
    assert.notEqual(location.segments[0], "meetings");
  });
}

// The mirror writes only inside its base path, whatever a location or title
// contains; the managed folder layout rides on top of that guarantee.
describeExportSafety();

function describeExportSafety() {
  const mirrorWith = (t) => {
    const basePath = fs.mkdtempSync(path.join(os.tmpdir(), "gransper-managed-folder-"));
    t.after(() => fs.rmSync(basePath, { recursive: true, force: true }));
    markdownMirror.init(basePath);
    return basePath;
  };

  test("a meeting note mirrors under meetings/ with its report inside the note file", (t) => {
    const basePath = mirrorWith(t);
    const note = {
      id: 21,
      title: "Daily standup",
      note_type: "meeting",
      content: "Blockers: staging down",
      enhanced_content: "## Updates by Person\n- Jake: shipping reports",
      created_at: "2026-12-05T10:00:00Z",
    };

    markdownMirror.writeNote(note, { segments: ["meetings"], space: "meetings" });

    const notePath = markdownMirror.getNotePath(21);
    assert.ok(notePath, "the note file was written");
    assert.equal(
      path.relative(basePath, notePath).split(path.sep)[0],
      "meetings",
      "the file sits under the managed meetings/ directory"
    );
    const body = fs.readFileSync(notePath, "utf8");
    assert.ok(body.includes("## Updates by Person"), "the typed report is in the note file");
    // The mirror writes the generated report (enhanced_content) as the note
    // body; the raw notes it was generated from live in the note itself.
  });

  test("export never escapes the managed folder, whatever a title or location contains", (t) => {
    const basePath = mirrorWith(t);

    markdownMirror.writeNote(
      {
        id: 22,
        title: "../../escape",
        note_type: "meeting",
        content: "body",
      },
      { segments: ["meetings", "../outside"], space: "meetings" }
    );

    const notePath = markdownMirror.getNotePath(22);
    assert.ok(notePath, "the note still exports");
    assert.equal(
      path.relative(basePath, notePath).startsWith(`..${path.sep}`),
      false,
      "the written path stays inside the managed folder"
    );
    assert.equal(
      fs.existsSync(path.resolve(basePath, "..", "outside")),
      false,
      "nothing was written outside the managed folder"
    );
  });

  test("meeting note file names stay the mirror's id-slug convention", (t) => {
    mirrorWith(t);
    markdownMirror.writeNote(
      { id: 23, title: "Design Review: Payments", note_type: "meeting", content: "body" },
      { segments: ["meetings"], space: "meetings" }
    );
    const notePath = markdownMirror.getNotePath(23);
    // The slug renders ':' as '-', so "Review: Payments" keeps both dashes.
    assert.equal(path.basename(notePath), "23-design-review--payments.md");
  });
}
