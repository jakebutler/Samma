const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

test("report listener skips a remote note before consulting recording state, calendars or models", async (t) => {
  const trigger = require.resolve("../../../src/stores/meetingReportTrigger.ts");
  let listener;
  const activity = [];
  const original = Module._load;
  t.mock.method(Module, "_load", function (request, parent, main) {
    if (parent?.filename === trigger) {
      if (request === "./meetingRecordingStore")
        return {
          useMeetingRecordingStore: {
            getState: () => {
              activity.push("recording");
              return { isTranscribing: true, recordingNoteId: 1 };
            },
          },
        };
      return {};
    }
    return original.call(this, request, parent, main);
  });
  t.after(() => {
    delete global.window;
    delete require.cache[trigger];
  });
  global.window = {
    electronAPI: {
      onNoteUpdated: (fn) => {
        listener = fn;
      },
    },
  };
  require(trigger).bindMeetingReportTrigger();
  const note = {
    id: 1,
    note_type: "meeting",
    transcript: "complete",
    calendar_event_id: "calendar",
  };
  listener({ ...note, origin: "remote" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(activity, []);
  listener(note);
  assert.deepEqual(activity, ["recording"]);
});
