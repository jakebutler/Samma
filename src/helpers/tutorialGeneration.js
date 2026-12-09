const fs = require("node:fs");
const { randomUUID, createHash } = require("node:crypto");
const { fail, TutorialError } = require("./tutorialDraftStorage");
const { isLocalModelPolicyRefusal } = require("./localModelPolicyGate");
const { withTutorialInference } = require("./tutorialInferenceScope");
const { tutorialShots, basicMarkdown, rewrittenImages } = require("./tutorialContent");
const { getWhisperLanguageHint } = require("../utils/languageSupport.ts");
const { estimateTokens } = require("./llamaContextPolicy");
const { stripThinkingTags } = require("./stripThinking");
const { compileTemplatePrompt } = require("./templatePrompts");
const { TUTORIAL_TEMPLATE_CONTEXT, TUTORIAL_SECTIONS } = require("./tutorialPrompt");

const systemPrompt = compileTemplatePrompt(
  { prompt: TUTORIAL_TEMPLATE_CONTEXT, sections: TUTORIAL_SECTIONS },
  { hasPlainTranscript: true }
);

function missingModel(stage) {
  fail(stage === "write" ? "writer_model_missing" : "transcription_model_missing", stage);
}

// Recheck the descriptor after opening: every input is a regular, single-link
// file in the main-owned draft, including when a writer elides duplicate shots.
async function readInput(ctx, file, signal) {
  let handle;
  try {
    handle = await fs.promises.open(
      ctx.inputPath(file),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size) fail("input_missing", "save");
    if (file === ctx.manifest.audioFile && stat.size !== ctx.manifest.audioBytes)
      fail("input_missing", "save");
    return await handle.readFile({ signal });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TutorialError) throw error;
    fail("input_missing", "save");
  } finally {
    await handle?.close();
  }
}

// The text-only writer cannot inspect pixels. Only accept an omission if at
// least one frame of the same consecutive, byte-identical group still renders.
async function checkOmittedShots(ctx, shots, images) {
  if (shots.length === images.length) return;
  const retained = new Set(images);
  let previous,
    groupKept = false;
  for (const { file } of shots) {
    const bytes = await readInput(ctx, file, ctx.signal);
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== previous) {
      if (previous && !groupKept) fail("writing_failed", "write");
      previous = digest;
      groupKept = false;
    }
    if (retained.has(file)) groupKept = true;
  }
  if (!groupKept) fail("writing_failed", "write");
}

function transcriptBody(result, shots) {
  if (!result?.success) {
    if (result?.message === "No audio detected") fail("no_speech", "transcribe");
    fail("transcription_failed", "transcribe");
  }
  if (typeof result.text !== "string") fail("transcription_failed", "transcribe");
  const text = result.text.trim();
  if (!/[\p{L}\p{N}]/u.test(text) || /^\[\s*blank_audio\s*\]$/i.test(text))
    fail("no_speech", "transcribe");
  // WhisperManager already converts verbose_json seconds and CLI offsets to
  // milliseconds. Round fractional milliseconds once for the checkpoint schema.
  if (result.segments != null && !Array.isArray(result.segments))
    fail("transcription_failed", "transcribe");
  const segments = (result.segments ?? []).flatMap((s) => {
    if (typeof s?.text !== "string" || !s.text.trim()) return [];
    const start = Math.round(s.start),
      end = Math.round(s.end);
    if (
      !Number.isFinite(s.start) ||
      !Number.isFinite(s.end) ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start
    )
      return [];
    return [{ start, end, text: s.text.trim() }];
  });
  return { text, segments, basicMarkdown: basicMarkdown(text, segments, shots) };
}

function createTutorialGeneration({ whisper, writer, models, policy, vadOptions }) {
  // Both validating a picker selection and running inference require the
  // specific local model on disk AND a current grant for this account.
  async function withModel(stage, id, signal, operation) {
    signal.throwIfAborted();
    try {
      const installed =
        stage === "write" ? await models.isModelDownloaded(id) : whisper.isModelDownloaded(id);
      if (!installed) missingModel(stage);
    } catch (error) {
      if (isLocalModelPolicyRefusal(error)) throw error;
      missingModel(stage);
    }
    signal.throwIfAborted();
    const lease = await policy.authorize(stage === "write" ? "llm" : "transcription", id);
    try {
      const combined = AbortSignal.any([signal, lease.signal]);
      combined.throwIfAborted();
      policy.assertCurrent(lease);
      let result;
      try {
        result = await policy.runWithLease(lease, () => operation(combined));
      } catch (error) {
        // Native cancellation often surfaces as a generic transport error.
        combined.throwIfAborted();
        throw error;
      }
      combined.throwIfAborted();
      policy.assertCurrent(lease);
      return result;
    } finally {
      policy.release(lease);
    }
  }

  async function infer(ctx, stage, id, operation) {
    try {
      await ctx.waitForOwner();
      return await withModel(stage, id, ctx.signal, operation);
    } catch (error) {
      ctx.assertCurrent();
      if (error instanceof TutorialError) throw error;
      if (["POLICY_UNRESOLVABLE", "LOCAL_MODEL_BUSY"].includes(error?.code)) fail("busy", stage);
      if (
        isLocalModelPolicyRefusal(error) ||
        ["MODEL_NOT_FOUND", "MODEL_NOT_DOWNLOADED"].includes(error?.code)
      )
        missingModel(stage);
      if (stage === "write" && ["CONTEXT_TOO_LARGE", "OUTPUT_TRUNCATED"].includes(error?.code)) {
        const failure = new TutorialError("writing_failed", stage);
        failure.reason =
          error.code === "CONTEXT_TOO_LARGE" ? "writer_context_limit" : "writer_output_limit";
        throw failure;
      }
      fail(stage === "write" ? "writing_failed" : "transcription_failed", stage);
    }
  }

  return {
    async validateModel({ stage, modelId }, _manifest, signal) {
      try {
        return await withModel(stage, modelId, signal, () => true);
      } catch (error) {
        if (error?.code === "POLICY_UNRESOLVABLE" && !signal.aborted) fail("busy", stage);
        // TutorialDrafts checks scope after validation, before saving the override.
        return false;
      }
    },
    async generate(ctx) {
      const { manifest } = ctx;
      const { whisperModel, language, writerModel } = manifest.settings;
      const shots = tutorialShots(manifest);
      if (!ctx.transcript) {
        // The stored preference also keys T2's checkpoint. Record the actual
        // decoder hint separately when a cloud-only language falls back to auto.
        const whisperLanguage =
          language === "auto" ? null : (getWhisperLanguageHint(language) ?? null);
        const result = await infer(ctx, "transcribe", whisperModel, (signal) =>
          withTutorialInference(whisper.getModelPath(whisperModel), async () => {
            const audio = await readInput(ctx, manifest.audioFile, signal);
            ctx.assertCurrent();
            signal.throwIfAborted();
            return whisper.transcribeLocalWhisper(audio, {
              ...vadOptions(),
              model: whisperModel,
              language: whisperLanguage,
              withSegments: true,
              signal,
            });
          })
        );
        ctx.assertCurrent();
        ctx.checkpointTranscript({ ...transcriptBody(result, shots), whisperLanguage });
      }
      const material = ctx.transcript.basicMarkdown;
      if (ctx.mode === "basic" || !writerModel) {
        ctx.checkpointOutput({
          markdown: material,
          resultKind: "basic",
          images: shots.map((s) => s.file),
        });
        return;
      }
      if (manifest.phase !== "writing") ctx.setPhase("writing");
      const reply = await infer(ctx, "write", writerModel, (signal) =>
        withTutorialInference(null, async () => {
          const requestId = randomUUID();
          const cancel = () => writer.cancel(requestId);
          signal.addEventListener("abort", cancel, { once: true });
          try {
            signal.throwIfAborted();
            return await writer.processText(material, writerModel, {
              requestId,
              systemPrompt,
              temperature: 0.3,
              // Allow a material-length rewrite plus room for headings and steps.
              // The model manager fits this reservation to the local context.
              maxTokens: Math.max(2048, Math.ceil(estimateTokens(material) * 1.5)),
              refuseClippedByWindow: true,
              requireCompleteOutput: true,
              // The explicit response format also requires finish_reason "stop"
              // and an actual answer in message.content at the llama boundary.
              responseFormat: { type: "text" },
              busyWaitMs: 0,
              signal,
            });
          } finally {
            signal.removeEventListener("abort", cancel);
          }
        })
      );
      ctx.assertCurrent();
      const markdown = stripThinkingTags(reply);
      const images = rewrittenImages(markdown, shots);
      await checkOmittedShots(ctx, shots, images);
      ctx.assertCurrent();
      ctx.checkpointOutput({ markdown: markdown.trim(), resultKind: "rewritten", images });
    },
  };
}

module.exports = { createTutorialGeneration };
