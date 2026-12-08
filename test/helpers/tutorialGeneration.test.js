const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const MarkdownIt = require("markdown-it");
const { TutorialDrafts, TutorialError } = require("../../src/helpers/tutorialDrafts");
const { wavHeader } = require("../../src/helpers/tutorialAudioWriter");
const { createTutorialGeneration } = require("../../src/helpers/tutorialGeneration");
const { rewrittenImages } = require("../../src/helpers/tutorialContent");
const {
  withTutorialInference,
  assertTutorialEndpoint,
  suppressInferenceLog,
} = require("../../src/helpers/tutorialInferenceScope");

const narration = {
  success: true,
  text: "Open Settings. Check the account. Press Export.",
  segments: [
    { start: 0, end: 500.25, text: "Open Settings." },
    { start: 1000.1, end: 1800, text: "Check the account." },
    { start: 2000, end: 2500, text: "Press Export." },
  ],
};
const captures = [
  [50, "click"],
  [150, "click"],
  [150, "manual", true],
  [1900, "manual"],
  [3000, "manual", true],
];
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4IScCAAKsAPs2xCzlAAAAAElFTkSuQmCC",
  "base64"
);
const greenPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQO6EBAAIWAQ+Ck/AWAAAAAElFTkSuQmCC",
  "base64"
);
const fileName = (n) => `shot-${String(n).padStart(4, "0")}.png`;
const ref = (id, n) => `tutorial-${id}-assets/${fileName(n)}`;
const image = (id, n) => `![screenshot](${ref(id, n)})`;
const coded = (code) => Object.assign(new Error("private engine detail"), { code });
const failed = (code, stage) => ({ success: false, code, stage });

// Use the production adapter factory and the frozen service/atomic storage at
// every restart. Only native models, policy authority and the T4 DB boundary
// are replaced; publishing receives the actual on-disk output checkpoint.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-t3-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "tutorial-sessions");
  const notes = new Map();
  let owner = "A";
  function open(hooks = {}) {
    const calls = { stt: [], write: [], checks: [], leases: [], released: [] };
    const installed = (stage, id) => {
      calls.checks.push([stage, id]);
      return hooks.installed ? hooks.installed(stage, id) : true;
    };
    const service = new TutorialDrafts({
      root,
      getOwner: () => owner,
      diagnose: hooks.diagnose,
      lookupPublication: (id) =>
        notes.has(id) ? { state: "live", noteId: notes.get(id).noteId } : { state: "absent" },
      publish: (ctx) => {
        if (hooks.publish) hooks.publish(ctx);
        const note = { noteId: notes.size + 1, resultKind: ctx.output.resultKind };
        notes.set(ctx.manifest.id, {
          ...note,
          transcript: ctx.transcript,
          output: JSON.parse(fs.readFileSync(path.join(root, ctx.manifest.id, "output.json"))),
        });
        return note;
      },
      ...createTutorialGeneration({
        whisper: {
          isModelDownloaded: (id) => installed("transcribe", id),
          getModelPath: (id) => `/local-models/${id}`,
          transcribeLocalWhisper(audio, options) {
            calls.stt.push(options);
            assert.equal(audio.readUInt32LE(40), audio.length - 44);
            return hooks.transcribe ? hooks.transcribe(options) : narration;
          },
        },
        writer: {
          cancel(requestId) {
            calls.write.at(-1).cancelled = requestId;
          },
          processText(material, id, options) {
            calls.write.push({ material, id, options });
            return hooks.write ? hooks.write(material, options) : material;
          },
        },
        models: { isModelDownloaded: (id) => installed("write", id) },
        policy: {
          authorize(scope, id) {
            hooks.authorize?.(scope, id);
            if (hooks.deny?.(scope, id)) throw coded("POLICY_MODEL_BLOCKED");
            const controller = new AbortController();
            const lease = { scope, id, signal: controller.signal, controller };
            calls.leases.push(lease);
            return lease;
          },
          assertCurrent(lease) {
            lease.signal.throwIfAborted();
          },
          runWithLease: (_, work) => work(),
          release(lease) {
            calls.released.push(lease);
          },
        },
        vadOptions: () => ({ vadEnabled: true }),
      }),
    });
    return {
      service,
      calls,
      run: (id, mode = "retry", override) =>
        service.run({ draftId: id, mode, ...(override && { override }) }),
    };
  }
  function seal({
    writerModel = "writer",
    whisperModel = "base",
    language = "de",
    shots = captures,
    sameImages = true,
  } = {}) {
    const { storage } = open().service;
    const id = randomUUID(),
      folder = storage.create(id);
    const audioPath = path.join(folder, "narration.wav");
    const audio = Buffer.alloc(16000 * 2 * 4, 0x11);
    fs.writeFileSync(audioPath, Buffer.concat([wavHeader(audio.length, 16000), audio]));
    const events = shots.map(([t, source, nearUniform = false], index) => {
      const screenshotPath = path.join(folder, fileName(index + 1));
      fs.writeFileSync(screenshotPath, sameImages || index % 2 ? png : greenPng);
      return { seq: index + 1, t, source, nearUniform, screenshotPath };
    });
    storage.seal(
      { id, audioPath, events, startedAt: 1000, endedAt: 5000 },
      owner,
      { writerModel, whisperModel, language },
      false
    );
    return id;
  }
  return {
    root,
    open,
    seal,
    notes,
    setOwner(account) {
      owner = account;
    },
  };
}

test("writer fault → fresh services → save basic, exact original narration and portable frames, zero model calls", async (t) => {
  const h = fixture(t),
    id = h.seal();
  const folder = path.join(h.root, id);
  const originals = Object.fromEntries(
    fs
      .readdirSync(folder)
      .filter((f) => f !== "draft.json")
      .map((f) => [f, fs.readFileSync(path.join(folder, f))])
  );
  const expected = [
    `Open Settings.\n${image(id, 2)}\n${image(id, 3)} (screenshot may be blocked or blank)`,
    "Check the account.",
    `Press Export.\n${image(id, 4)}`,
    `## Screenshots without narration\n\n${image(id, 5)} (screenshot may be blocked or blank)`,
  ].join("\n\n");
  let phaseAtWrite, transcriptAtWrite;
  const first = h.open({
    write() {
      phaseAtWrite = JSON.parse(fs.readFileSync(path.join(folder, "draft.json"))).phase;
      transcriptAtWrite = JSON.parse(fs.readFileSync(path.join(folder, "transcript.json")));
      throw coded("INFERENCE_FAILED");
    },
  });
  assert.deepEqual(await first.run(id), failed("writing_failed", "write"));
  assert.equal(phaseAtWrite, "writing");
  assert.equal(transcriptAtWrite.text, narration.text);
  assert.equal(transcriptAtWrite.basicMarkdown, expected);
  assert.equal(first.calls.write.length, 1);
  const [{ material, options }] = first.calls.write;
  assert.equal(material, expected);
  assert.equal(options.requireCompleteOutput, true);
  assert.deepEqual(options.responseFormat, { type: "text" });
  assert.equal(options.busyWaitMs, 0);
  const [request] = first.calls.stt;
  assert.equal(request.withSegments, true);
  assert.equal(request.vadEnabled, true);
  assert.equal(request.language, "de");
  assert.equal(request.model, "base");
  assert.deepEqual(first.calls.leases, first.calls.released);
  for (const [file, bytes] of Object.entries(originals))
    assert.deepEqual(fs.readFileSync(path.join(folder, file)), bytes);
  assert.equal(fs.existsSync(path.join(folder, "output.json")), false);
  const never = () => {
    throw new Error("unexpected model access on resume");
  };
  const fresh = h.open({ transcribe: never, write: never, installed: never });
  await fresh.service.recover();
  assert.deepEqual(fresh.service.list().drafts[0].actions, ["retry", "saveBasic", "discard"]);
  assert.deepEqual(await fresh.run(id, "basic"), { success: true, noteId: 1, resultKind: "basic" });
  assert.deepEqual(fresh.calls, { stt: [], write: [], checks: [], leases: [], released: [] });
  const { output, transcript } = h.notes.get(id);
  assert.equal(transcript.segments[0].end, 500);
  assert.equal(output.markdown, expected);
  assert.deepEqual(output.images, [2, 3, 4, 5].map(fileName));
  const html = new MarkdownIt().render(expected);
  for (const n of [2, 3, 4, 5]) assert.ok(html.includes(`src="${ref(id, n)}"`));
  assert.equal(fs.existsSync(folder), false);
});

test("missing and denied models, runtime error and silence expose stage-specific actions", async (t) => {
  for (const [name, opts, settings, code, stage] of [
    ["unset STT", {}, { whisperModel: null }, "transcription_model_missing", "transcribe"],
    [
      "uninstalled STT",
      { installed: () => false },
      {},
      "transcription_model_missing",
      "transcribe",
    ],
    [
      "denied STT",
      { deny: (s) => s === "transcription" },
      {},
      "transcription_model_missing",
      "transcribe",
    ],
    [
      "STT error",
      {
        transcribe: () => {
          throw coded("engine");
        },
      },
      {},
      "transcription_failed",
      "transcribe",
    ],
    [
      "failed response",
      { transcribe: () => ({ success: false, error: "invalid_response" }) },
      {},
      "transcription_failed",
      "transcribe",
    ],
    [
      "silence",
      { transcribe: () => ({ success: false, message: "No audio detected" }) },
      {},
      "no_speech",
      "transcribe",
    ],
    [
      "punctuation only",
      { transcribe: () => ({ success: true, text: "… " }) },
      {},
      "no_speech",
      "transcribe",
    ],
    ["empty", { transcribe: () => ({ success: true, text: "  " }) }, {}, "no_speech", "transcribe"],
    [
      "blank marker",
      { transcribe: () => ({ success: true, text: "[BLANK_AUDIO]" }) },
      {},
      "no_speech",
      "transcribe",
    ],
    [
      "missing writer",
      { installed: (s) => s === "transcribe" },
      {},
      "writer_model_missing",
      "write",
    ],
    ["denied writer", { deny: (s) => s === "llm" }, {}, "writer_model_missing", "write"],
    [
      "writer busy",
      {
        write: () => {
          throw coded("LOCAL_MODEL_BUSY");
        },
      },
      {},
      "busy",
      "write",
    ],
    ["empty writer", { write: () => "" }, {}, "writing_failed", "write"],
  ])
    await t.test(name, async (t) => {
      const h = fixture(t),
        id = h.seal(settings),
        { run, calls } = h.open(opts);
      assert.deepEqual(await run(id), failed(code, stage));
      const fresh = h.open(),
        [row] = fresh.service.list().drafts;
      assert.deepEqual(row.failure, { code, stage });
      assert.deepEqual(calls.leases, calls.released);
      assert.equal(row.hasTranscript, stage === "write");
      const actions =
        stage === "write"
          ? [
              "retry",
              ...(code === "writer_model_missing" ? ["chooseWriter"] : []),
              "saveBasic",
              "discard",
            ]
          : ["retry", "chooseTranscriber", "discard"];
      assert.deepEqual(row.actions, actions);
      if (stage === "transcribe")
        assert.equal((await fresh.run(id, "basic")).code, "invalid_request");
      assert.equal(h.notes.size, 0);
    });
});

test("writer limits keep the transcript and expose a safe reason and basic recovery", async (t) => {
  for (const [code, reason] of [
    ["CONTEXT_TOO_LARGE", "writer_context_limit"],
    ["OUTPUT_TRUNCATED", "writer_output_limit"],
  ]) {
    const h = fixture(t);
    const id = h.seal();
    const diagnostics = [];
    const first = h.open({
      write: () => {
        throw coded(code);
      },
      diagnose: (...args) => diagnostics.push(args),
    });
    assert.deepEqual(await first.run(id), { ...failed("writing_failed", "write"), reason });
    assert.deepEqual(diagnostics, [[id, reason]]);
    const fresh = h.open({ installed: () => assert.fail("unexpected inference on basic save") });
    const [row] = fresh.service.list().drafts;
    assert.deepEqual(row.actions, ["retry", "saveBasic", "discard"]);
    assert.equal(fs.existsSync(path.join(h.root, id, "output.json")), false);
    assert.equal((await fresh.run(id, "basic")).resultKind, "basic");
    assert.equal(h.notes.get(id).transcript.text, narration.text);
  }
});

test("unresolved policy refuses inference and picker changes until a retry is authorized", async (t) => {
  for (const [stage, scope] of [
    ["transcribe", "transcription"],
    ["write", "llm"],
  ]) {
    const h = fixture(t);
    const id = h.seal();
    let unresolved = true;
    const first = h.open({
      authorize(s) {
        if (unresolved && s === scope) throw coded("POLICY_UNRESOLVABLE");
      },
    });
    assert.deepEqual(await first.run(id), failed("busy", stage));
    assert.equal(first.calls.stt.length, Number(stage === "write"));
    assert.equal(first.calls.write.length, 0);
    assert.deepEqual(first.service.list().drafts[0].failure, { stage, code: "busy" });
    unresolved = false;
    assert.equal((await first.run(id)).resultKind, "rewritten");
    assert.equal(first.calls.stt.length, 1);

    const missing = h.seal();
    const picker = h.open({
      installed: (_, id) => id !== (stage === "write" ? "writer" : "base"),
      authorize(s) {
        if (s === scope) throw coded("POLICY_UNRESOLVABLE");
      },
    });
    assert.equal(
      (await picker.run(missing)).code,
      stage === "write" ? "writer_model_missing" : "transcription_model_missing"
    );
    const settings = picker.service.storage.manifest(missing).settings;
    assert.deepEqual(
      await picker.run(missing, "retry", { stage, modelId: "replacement" }),
      failed("busy", stage)
    );
    assert.deepEqual(picker.service.storage.manifest(missing).settings, settings);
    assert.equal(picker.calls.stt.length, Number(stage === "write"));
    assert.equal(picker.calls.write.length, 0);
  }
});

test("picker checks installation and policy before persisting an override; writer replacement reuses STT", async (t) => {
  const h = fixture(t),
    id = h.seal({ whisperModel: null });
  const denied = h.open({
    installed: (_, id) => id !== "missing",
    deny: (_, id) => id === "denied",
  });
  assert.deepEqual(await denied.run(id), failed("transcription_model_missing", "transcribe"));
  for (const bad of ["missing", "denied"]) {
    assert.deepEqual(
      await denied.run(id, "retry", { stage: "transcribe", modelId: bad }),
      failed("transcription_model_missing", "transcribe")
    );
    assert.equal(denied.service.storage.manifest(id).settings.whisperModel, null);
  }
  const initial = h.open({ installed: (_, id) => id !== "writer" });
  assert.deepEqual(
    await initial.run(id, "retry", { stage: "transcribe", modelId: "small" }),
    failed("writer_model_missing", "write")
  );
  assert.equal(initial.calls.stt[0].model, "small");
  const checkpoint = initial.service.storage.read(id, "transcript.json");
  const fresh = h.open({
    transcribe() {
      throw coded("unexpected STT");
    },
  });
  assert.equal(
    (await fresh.run(id, "retry", { stage: "write", modelId: "local-2" })).resultKind,
    "rewritten"
  );
  assert.equal(fresh.calls.stt.length, 0);
  assert.deepEqual(fresh.calls.checks, [
    ["write", "local-2"],
    ["write", "local-2"],
  ]);
  assert.equal(fresh.calls.write[0].id, "local-2");
  assert.deepEqual(h.notes.get(id).transcript, checkpoint);
  assert.equal(h.notes.get(id).output.writerModel, "local-2");
});

test("without a writer, narration with zero, untimed or partially timed shots remains complete", async (t) => {
  const h = fixture(t);
  const id1 = h.seal({ writerModel: null, shots: [] });
  const flat = "Dictate ![fake](https://outside.invalid/p.png) and <img src=x>.";
  const first = h.open({ transcribe: () => ({ success: true, text: flat }) });
  assert.equal((await first.run(id1)).resultKind, "basic");
  const out = h.notes.get(id1).output;
  assert.deepEqual(out.images, []);
  const html = new MarkdownIt({ html: true }).render(out.markdown);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /!\[fake\]/);
  const id2 = h.seal({ writerModel: null });
  const segmentless = h.open({ transcribe: () => ({ success: true, text: "Full text." }) });
  assert.equal((await segmentless.run(id2)).resultKind, "basic");
  assert.ok(
    h.notes.get(id2).output.markdown.startsWith("Full text.\n\n## Screenshots without narration")
  );
  const id3 = h.seal({ writerModel: null });
  const partial = h.open({
    transcribe: () => ({ ...narration, segments: narration.segments.filter((_, i) => i !== 1) }),
  });
  assert.equal((await partial.run(id3)).resultKind, "basic");
  assert.match(h.notes.get(id3).output.markdown, /Check the account\.\n\nPress Export\./);
  assert.ok(h.notes.get(id3).output.markdown.includes(ref(id3, 2)));
  assert.ok(!h.notes.get(id3).output.markdown.includes(id2));
  assert.ok([first, segmentless, partial].every((x) => x.calls.write.length === 0));
});

test("writer can omit consecutive duplicate frames; distinct images may not disappear", async (t) => {
  for (const sameImages of [true, false]) {
    const h = fixture(t),
      id = h.seal({ sameImages });
    const { run } = h.open({ write: (text) => text.replace(image(id, 3), "") });
    const result = await run(id);
    if (sameImages) {
      assert.equal(result.resultKind, "rewritten");
      assert.deepEqual(h.notes.get(id).output.images, [2, 4, 5].map(fileName));
    } else assert.deepEqual(result, failed("writing_failed", "write"));
  }
});

test("rejects malformed, external, repeated, reordered, unrendered and cross-draft image references or empty content", () => {
  const id = randomUUID();
  const shots = [1, 2].map((n) => ({ ref: ref(id, n), file: fileName(n) }));
  for (const md of [
    "  ",
    "NOTHING_TO_SUMMARIZE",
    "# Steps",
    image(id, 1),
    image(id, 1) + " (screenshot may be blocked or blank)",
    "Read.\n" + image(id, 2) + image(id, 1),
    "Read.\n" + image(id, 1).repeat(2),
    "Read.\n" + image(randomUUID(), 1),
    "Read.\n" + image(id, 99),
    "Read.\n![x](https://outside.invalid/x.png)",
    "Read.\n![x](../x.png)",
    "Read.\n![x](/tmp/x.png)",
    "Read.\n" + image(id, 1) + "\n![x][ext]\n\n[ext]: https://ex.invalid/x",
    "Read.\n" + image(id, 1) + '\n<img src="https://ex.invalid/x">',
    "Read.\n" + image(id, 1) + "\n![broken](",
    "Read.\n" + image(id, 1) + "\n[screenshot](https://ex.invalid/x.png)",
    "Read.\n```md\n" + image(id, 1) + "\n```",
    "Read.\n\\" + image(id, 1),
  ])
    assert.throws(() => rewrittenImages(md, shots), { code: "writing_failed", stage: "write" }, md);
});

test("durable output resumes publication after failure with no model access", async (t) => {
  const h = fixture(t),
    id = h.seal();
  const initial = h.open({
    publish() {
      throw new TutorialError("export_failed", "export");
    },
  });
  assert.deepEqual(await initial.run(id), failed("export_failed", "export"));
  const checkpoint = initial.service.storage.read(id, "output.json");
  const fresh = h.open({
    installed() {
      throw coded("unexpected");
    },
  });
  assert.equal((await fresh.run(id)).resultKind, "rewritten");
  assert.deepEqual(h.notes.get(id).output, checkpoint);
  assert.deepEqual(fresh.calls.checks, []);
});

test("scope loss and policy revocation reach native requests and block late checkpoints", async (t) => {
  for (const stage of ["transcribe", "write"])
    for (const change of ["account", "policy"]) {
      const h = fixture(t),
        id = h.seal();
      const started = Promise.withResolvers(),
        finish = Promise.withResolvers();
      const pause = (signal) => {
        started.resolve(signal);
        return finish.promise;
      };
      const { run, calls, service } = h.open(
        stage === "write"
          ? { write: (_, { signal }) => pause(signal) }
          : { transcribe: ({ signal }) => pause(signal) }
      );
      const result = run(id);
      const signal = await started.promise;
      if (change === "account") {
        h.setOwner("B");
        service.scopeChanged();
      } else calls.leases.at(-1).controller.abort(coded("POLICY_MODEL_BLOCKED"));
      assert.equal(signal.aborted, true);
      if (stage === "write")
        assert.equal(calls.write[0].cancelled, calls.write[0].options.requestId);
      if (change === "policy") finish.reject(coded("SOCKET_CLOSED"));
      else finish.resolve(stage === "write" ? "late text" : narration);
      const receipt = await result;
      assert.equal(
        receipt.code,
        change === "account"
          ? "not_found"
          : stage === "write"
            ? "writer_model_missing"
            : "transcription_model_missing"
      );
      assert.equal(fs.existsSync(path.join(h.root, id, "output.json")), false);
      assert.equal(fs.existsSync(path.join(h.root, id, "transcript.json")), stage === "write");
      assert.deepEqual(calls.leases, calls.released);
    }
});

test("tutorial inference guards the actual Whisper destination and suppresses engine content logging in its async scope", async () => {
  const local = { modelPath: "/models/base", hostname: "127.0.0.1", isRemote: false };
  await withTutorialInference(local.modelPath, async () => {
    await Promise.resolve();
    assert.doesNotThrow(() => assertTutorialEndpoint(local));
    for (const change of [
      { isRemote: true },
      { hostname: "outside.invalid" },
      { modelPath: "/models/other" },
    ])
      assert.throws(() => assertTutorialEndpoint({ ...local, ...change }), {
        code: "LOCAL_MODEL_BUSY",
      });
    assert.ok(suppressInferenceLog());
  });
  assert.equal(suppressInferenceLog(), false);
  assert.doesNotThrow(() => assertTutorialEndpoint({ isRemote: true }));
});

test("a failed transcript or output checkpoint replays from the previous durable stage", async (t) => {
  for (const artifact of ["transcript.json", "output.json"]) {
    await t.test(artifact, async (t) => {
      const h = fixture(t);
      const id = h.seal();
      const first = h.open();
      const storage = first.service.storage;
      const write = storage.write.bind(storage);
      storage.write = (id, name, data) => {
        if (name === artifact) throw coded("ENOSPC");
        return write(id, name, data);
      };
      assert.deepEqual(await first.run(id), failed("note_save_failed", "save"));
      assert.equal(h.notes.size, 0);
      assert.equal(first.calls.stt.length, 1);
      const passedTranscription = artifact === "output.json";
      assert.equal(first.calls.write.length, Number(passedTranscription));
      assert.equal(fs.existsSync(path.join(h.root, id, artifact)), false);
      const fresh = h.open();
      assert.equal((await fresh.run(id)).resultKind, "rewritten");
      assert.equal(fresh.calls.stt.length, Number(!passedTranscription));
      assert.equal(fresh.calls.write.length, 1);
    });
  }
});

test("an ordinary writer retry after restart uses the stored settings and transcript", async (t) => {
  const h = fixture(t),
    id = h.seal();
  const initial = h.open({
    write() {
      throw coded("LOCAL_MODEL_BUSY");
    },
  });
  assert.deepEqual(await initial.run(id), failed("busy", "write"));
  const checkpoint = initial.service.storage.read(id, "transcript.json");
  const fresh = h.open({
    installed(stage) {
      return stage === "write";
    },
  });
  assert.equal((await fresh.run(id)).resultKind, "rewritten");
  assert.deepEqual(fresh.calls.checks, [["write", "writer"]]);
  assert.equal(fresh.calls.stt.length, 0);
  assert.equal(fresh.calls.write[0].material, checkpoint.basicMarkdown);
  assert.deepEqual(h.notes.get(id).transcript, checkpoint);
});

test("a cloud-only language preference records the auto-detect hint actually sent to local Whisper", async (t) => {
  const h = fixture(t),
    id = h.seal({ writerModel: null, language: "brx" });
  const { calls, run } = h.open();
  assert.equal((await run(id)).resultKind, "basic");
  assert.equal(calls.stt[0].language, null);
  assert.equal(h.notes.get(id).transcript.whisperLanguage, null);
  assert.equal(h.notes.get(id).transcript.language, "brx");
});
