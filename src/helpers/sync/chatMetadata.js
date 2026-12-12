// Rebuild both directions from the saved chat view's fields. In particular,
// never spread a tool result, model part, or a future renderer metadata key.
const record = (value) =>
  value && typeof value === "object" && !Array.isArray(value) && value.untrusted !== true;
// Also guard strings embedded in JSON (tool arguments, Markdown, selections).
// Only a real data URL (with a MIME type) or a long base64 image run: prose like
// "the data: a,b" or a short "/9j/" path must sync unchanged.
const dataUrl = /\bdata:[a-z]+\/[a-z0-9.+-]+(?:;[^\s,]*)?,[^\s"')<>]*/gi;
const base64Image =
  /(?:iVBORw0KGgo|\/9j\/|R0lGOD[dl]h|UklGR[A-Za-z0-9+/]{6}XRUJQ)[A-Za-z0-9+/_=-]{40,}/g;
const withoutImages = (value) =>
  typeof value === "string" ? value.replace(dataUrl, "").replace(base64Image, "") : value;
const safeText = (value) =>
  typeof value === "string" &&
  withoutImages(value) === value &&
  !/(?:image\/|"(?:image|screenshot|image_url|base64|untrusted)"\s*:|[a-z0-9+/]{256})/i.test(
    value
  ) &&
  !/iVBORw0KGgo|R0lGOD[dl]h|UklGR[A-Za-z0-9+/]{6}XRUJQ|\/9j\/[A-Za-z0-9+/]/.test(value);

function pick(value, strings, numbers = [], flags = []) {
  const result = {};
  if (!record(value)) return result;
  for (const key of strings) if (safeText(value[key])) result[key] = value[key];
  for (const key of numbers) if (Number.isFinite(value[key])) result[key] = value[key];
  for (const key of flags) if (typeof value[key] === "boolean") result[key] = value[key];
  return result;
}

function interaction(value) {
  const payload = pick(value.payload, [
    "kind",
    "target",
    "resource",
    "reason",
    "provider",
    "providerName",
    "scope",
    "message",
  ]);
  if (!payload.kind || !safeText(value.state)) return;
  if (payload.kind === "questions") {
    if (!Array.isArray(value.payload.questions)) return;
    payload.questions = value.payload.questions.filter(record).map((question) => {
      const q = pick(question, ["id", "kind", "prompt", "placeholder"]);
      if (Array.isArray(question.options))
        q.options = question.options
          .filter(record)
          .map((o) => pick(o, ["id", "label"], [], ["recommended"]));
      return q;
    });
  }
  const result = pick(value.result, ["status", "target", "reason"], [], ["ready"]);
  if (payload.questions && record(value.result?.answers)) {
    result.answers = Object.fromEntries(
      payload.questions.flatMap(({ id }) => {
        const answer = value.result.answers[id];
        if (!id) return [];
        if (Array.isArray(answer)) return [[id, answer.filter(safeText)]];
        return safeText(answer) ? [[id, answer]] : [];
      })
    );
  }
  return { payload, state: value.state, ...(result.status && { result }) };
}

function toolCall(value) {
  const call = pick(
    value,
    ["id", "name", "status", "actionKey"],
    ["startedAt", "finishedAt", "textOffset"],
    ["failed"]
  );
  if (!call.name) return null;
  const skill = call.name === "propose_skill" || call.name === "update_skill";
  call.arguments = "{}";
  if (!skill && typeof value.arguments === "string") {
    try {
      // Only trace arguments used by historyMessages and the step label.
      const args = JSON.parse(value.arguments);
      call.arguments = JSON.stringify(pick(args, ["query", "name", "title", "destination"]));
    } catch {
      /* Incomplete streamed arguments are not replayable. */
    }
  }
  const data = value.metadata;
  if (data?.untrusted !== true && safeText(value.result)) call.result = value.result;
  if (record(data)) {
    const metadata = pick(
      data,
      skill
        ? ["status", "kind", "name", "title", "versionId", "message"]
        : ["status", "destination", "reference", "url"]
    );
    if (["product-help", "grounded-help"].includes(data.kind)) {
      metadata.kind = data.kind;
      if (Array.isArray(data.sources))
        metadata.sources = data.sources
          .filter(record)
          .map((s) => pick(s, ["path", "url", "title", "source", "reason"]));
    }
    if (Object.keys(metadata).length) call.metadata = metadata;
  }
  if (record(value.interaction)) {
    const saved = interaction(value.interaction);
    if (saved) call.interaction = saved;
  }
  return call;
}

function chatMetadata(value) {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!record(value)) return null;
  const saved = pick(value, ["selectedContext"]);
  if (value.selectedContextSource === "external") saved.selectedContextSource = "external";
  const turn = pick(
    value.turn,
    ["status", "reasoning"],
    ["startedAt", "finishedAt"],
    ["unbackedClaim"]
  );
  if (Object.keys(turn).length) saved.turn = turn;
  if (Array.isArray(value.toolCalls)) {
    const calls = value.toolCalls.filter(record).map(toolCall).filter(Boolean);
    if (calls.length) saved.toolCalls = calls;
  }
  return Object.keys(saved).length ? saved : null;
}
module.exports = { chatMetadata, withoutImages };
