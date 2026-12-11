const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/services/ai/openRouterFreeFetch.ts");

const CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
const NOW = Date.UTC(2026, 11, 10, 12);
const MINUTE = 60_000;

const model = (id, overrides = {}) => ({
  id,
  name: id,
  contextLength: 131072,
  tools: true,
  structuredOutputs: false,
  image: false,
  mandatoryReasoning: false,
  created: 1_790_000_000,
  sizeB: 30,
  uptime: null,
  ...overrides,
});

// Ranked a to e by uptime, so a request goes out as [a, b, c], then [d, e], then the router.
const ROSTER = {
  fetchedAt: NOW,
  models: ["a", "b", "c", "d", "e"].map((name, index) =>
    model(`${name}/model:free`, { uptime: 100 - index })
  ),
};
const FIRST = ["a/model:free", "b/model:free", "c/model:free"];
const SECOND = ["d/model:free", "e/model:free"];

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

const completion = (modelId, text = "Hello.") =>
  json(200, { id: "gen-1", model: modelId, choices: [{ message: { content: text } }] });

const sse = (...events) =>
  new Response(events.map((event) => `${event}\n\n`).join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });

const delta = (modelId, text) =>
  `data: ${JSON.stringify({ model: modelId, choices: [{ delta: { content: text } }] })}`;

async function harness(responses, options = {}) {
  const { createOpenRouterFreeFetch } = await load();
  const log = {
    requests: [],
    cooled: [],
    cleared: [],
    answers: [],
    limits: [],
    refreshes: 0,
    ensured: 0,
  };
  const queue = [...responses];
  const freeFetch = createOpenRouterFreeFetch({
    fetch: async (input, init) => {
      const request = { url: String(input), init, body: JSON.parse(init.body) };
      log.requests.push(request);
      const next = queue.shift();
      if (!next) throw new Error("no response queued");
      return typeof next === "function" ? next(request) : next;
    },
    now: () => NOW,
    readRoster: () => (options.roster === undefined ? ROSTER : options.roster),
    readSettings: () => ({
      excluded: [],
      pinned: "",
      denyDataCollection: false,
      privacyAcknowledged: true,
      ...options.settings,
    }),
    readHealth: () => options.health ?? {},
    coolDown: (models, code, until) => log.cooled.push({ models: [...models], code, until }),
    clearCooldown: (id) => log.cleared.push(id),
    recordAnswer: (answer) => log.answers.push(answer),
    recordAccountLimit: (limit) => log.limits.push(limit),
    ensureFresh: () => (log.ensured += 1),
    refreshAfterMissingModel: () => (log.refreshes += 1),
    firstChunkDeadlineMs: options.firstChunkDeadlineMs,
    wholeAnswerDeadlineMs: options.wholeAnswerDeadlineMs,
  });
  const send = (body = {}, init = {}) =>
    freeFetch(CHAT_URL, {
      method: "POST",
      headers: { Authorization: "Bearer test-key" },
      ...init,
      body: JSON.stringify({
        model: "openrouter/free",
        messages: [{ role: "user", content: "hi" }],
        ...body,
      }),
    });
  return { freeFetch, send, log };
}

test("a request for any other model, or to any other server, passes through untouched", async () => {
  const { freeFetch, log } = await harness([completion("x"), completion("x"), completion("x")]);
  const paid = { method: "POST", body: JSON.stringify({ model: "openai/gpt-4.1-mini" }) };
  await freeFetch(CHAT_URL, paid);
  assert.equal(log.requests[0].init, paid);
  const elsewhere = { method: "POST", body: JSON.stringify({ model: "openrouter/free" }) };
  await freeFetch("https://example.com/v1/chat/completions", elsewhere);
  assert.equal(log.requests[1].init, elsewhere);
  const notChat = { method: "POST", body: JSON.stringify({ model: "openrouter/free" }) };
  await freeFetch("https://openrouter.ai/api/v1/embeddings", notChat);
  assert.equal(log.requests[2].init, notChat);
  assert.equal(log.ensured, 0);
  assert.deepEqual(log.answers, []);
});

test("only OpenRouter's chat completions endpoint is rewritten", async () => {
  const { isOpenRouterChatUrl } = await load();
  assert.equal(isOpenRouterChatUrl(CHAT_URL), true);
  assert.equal(isOpenRouterChatUrl("https://eu.openrouter.ai/api/v1/chat/completions"), true);
  assert.equal(isOpenRouterChatUrl("https://openrouter.ai/api/v1/models"), false);
  assert.equal(isOpenRouterChatUrl("https://notopenrouter.ai/api/v1/chat/completions"), false);
  assert.equal(isOpenRouterChatUrl("http://localhost:8080/v1/chat/completions"), false);
  assert.equal(isOpenRouterChatUrl("not a url"), false);
});

test("the request names the ranked models in `models` and keeps everything else", async () => {
  const { send, log } = await harness([completion("a/model:free")]);
  const response = await send({ temperature: 0.2, max_tokens: 400 });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, "Hello.");
  const [request] = log.requests;
  assert.deepEqual(request.body.models, FIRST);
  assert.equal("model" in request.body, false);
  assert.equal(request.body.temperature, 0.2);
  assert.equal(request.body.max_tokens, 400);
  assert.equal("provider" in request.body, false);
  assert.equal(request.init.headers.Authorization, "Bearer test-key");
  assert.equal(log.ensured, 1);
  assert.deepEqual(log.answers, [{ model: "a/model:free", at: NOW }]);
  assert.deepEqual(log.cleared, ["a/model:free"]);
  assert.deepEqual(log.cooled, []);
});

test("a request with tools or a picture goes only to models that take them", async () => {
  const roster = {
    fetchedAt: NOW,
    models: [
      model("a/text:free", { tools: false, uptime: 100 }),
      model("b/tools:free", { uptime: 90 }),
      model("c/vision:free", { image: true, uptime: 80 }),
    ],
  };
  const { send, log } = await harness(
    [completion("b/tools:free"), completion("c/vision:free"), completion("a/text:free")],
    { roster }
  );
  await send({ tools: [{ type: "function", function: { name: "search_notes" } }] });
  assert.deepEqual(log.requests[0].body.models, ["b/tools:free", "c/vision:free"]);
  await send({
    tools: [{ type: "function", function: { name: "search_notes" } }],
    messages: [
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: "data:image/jpeg;base64,AA" } }],
      },
    ],
  });
  // One model left: named as `model`, since there is nothing to fall back to in it.
  assert.equal(log.requests[1].body.model, "c/vision:free");
  assert.equal("models" in log.requests[1].body, false);
  await send();
  assert.equal(log.requests[2].body.models[0], "a/text:free");
});

test("with no list yet, OpenRouter's own free router answers and is named by its pick", async () => {
  const { send, log } = await harness([completion("google/gemma-4-31b-it:free")], { roster: null });
  await send();
  assert.equal(log.requests.length, 1);
  assert.equal(log.requests[0].body.model, "openrouter/free");
  assert.equal("models" in log.requests[0].body, false);
  assert.deepEqual(log.answers, [{ model: "google/gemma-4-31b-it:free", at: NOW }]);
  assert.deepEqual(log.cleared, []);
});

test("only providers that don't keep prompts, when the user asked for that", async () => {
  const { send, log } = await harness([completion("a/model:free")], {
    settings: { denyDataCollection: true },
  });
  await send({ provider: { sort: "throughput" } });
  assert.deepEqual(log.requests[0].body.provider, { sort: "throughput", data_collection: "deny" });
});

test("a rate-limited batch hands over to the next models and sits out", async () => {
  const { send, log } = await harness([
    json(
      429,
      { error: { code: 429, message: "Provider returned error" } },
      { "Retry-After": "120" }
    ),
    completion("d/model:free"),
  ]);
  const response = await send();
  assert.equal(response.status, 200);
  assert.deepEqual(log.requests[1].body.models, SECOND);
  assert.deepEqual(log.cooled, [
    { models: FIRST, code: "PROVIDER_RATE_LIMITED", until: NOW + 2 * MINUTE },
  ]);
  assert.deepEqual(log.answers, [{ model: "d/model:free", at: NOW, insteadOf: "a/model:free" }]);
});

test("a rate limit's wait is kept between half a minute and ten", async () => {
  const limited = (retryAfter) =>
    json(
      429,
      { error: { code: 429, message: "slow down" } },
      retryAfter ? { "Retry-After": retryAfter } : {}
    );
  for (const [retryAfter, expected] of [
    [undefined, MINUTE],
    ["5", MINUTE / 2],
    ["86400", 10 * MINUTE],
  ]) {
    const { send, log } = await harness([limited(retryAfter), completion("d/model:free")]);
    await send();
    assert.equal(log.cooled[0].until, NOW + expected, String(retryAfter));
  }
});

test("an outage moves on, and the router is the last resort", async () => {
  const { send, log } = await harness([
    json(503, { error: { code: 503, message: "No instances available" } }),
    json(502, { error: { code: 502, message: "Provider returned error" } }),
    completion("liquid/lfm-3-1.7b:free"),
  ]);
  const response = await send();
  assert.equal(response.status, 200);
  assert.deepEqual(
    log.requests.map(({ body }) => body.models ?? body.model),
    [FIRST, SECOND, "openrouter/free"]
  );
  assert.deepEqual(
    log.cooled.map(({ models, code, until }) => [models, code, until - NOW]),
    [
      [FIRST, "PROVIDER_UNAVAILABLE", 5 * MINUTE],
      [SECOND, "PROVIDER_UNAVAILABLE", 5 * MINUTE],
    ]
  );
  assert.deepEqual(log.answers, [
    { model: "liquid/lfm-3-1.7b:free", at: NOW, insteadOf: "a/model:free" },
  ]);
});

test("when every attempt fails, the caller gets the last failure as it came", async () => {
  const down = () => json(503, { error: { code: 503, message: "No instances available" } });
  const { send, log } = await harness([down(), down(), down()]);
  const response = await send();
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.message, "No instances available");
  assert.equal(log.requests.length, 3);
  assert.deepEqual(log.answers, []);
  // The router has no entry of its own to sit out.
  assert.deepEqual(
    log.cooled.map(({ models }) => models),
    [FIRST, SECOND]
  );
});

test("OpenRouter's own free-request limit stops the request: no other model escapes it", async () => {
  const { send, log } = await harness([
    json(429, {
      error: {
        code: 429,
        message:
          "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day",
        metadata: { headers: { "X-RateLimit-Reset": "1797033600000" } },
      },
    }),
  ]);
  const response = await send();
  assert.equal(response.status, 429);
  assert.equal(log.requests.length, 1);
  assert.deepEqual(log.cooled, []);
  assert.deepEqual(log.limits, [{ window: "day", resetAt: 1797033600000, at: NOW }]);
});

test("a refused key, an account in debt and a malformed request are not retried", async () => {
  for (const status of [401, 402, 400]) {
    const { send, log } = await harness([json(status, { error: { code: status, message: "no" } })]);
    const response = await send();
    assert.equal(response.status, status);
    assert.equal(log.requests.length, 1, String(status));
    assert.deepEqual(log.cooled, [], String(status));
  }
});

test("a model OpenRouter no longer offers sits out half an hour and the list is fetched again", async () => {
  const { send, log } = await harness([
    json(404, { error: { code: 404, message: "No endpoints found for a/model:free." } }),
    completion("d/model:free"),
  ]);
  await send();
  assert.deepEqual(log.cooled, [
    { models: FIRST, code: "PROVIDER_MODEL_NOT_FOUND", until: NOW + 30 * MINUTE },
  ]);
  assert.equal(log.refreshes, 1);
});

test("one listed id OpenRouter no longer knows is dropped and the rest of the list goes again", async () => {
  // OpenRouter's real answer: a 400 for the whole list, before any model is tried.
  const refusal = json(400, {
    error: { message: "b/model:free is not a valid model ID", code: 400 },
  });
  const { send, log } = await harness([refusal, completion("a/model:free")]);
  const response = await send();
  assert.equal(response.status, 200);
  assert.deepEqual(
    log.requests.map(({ body }) => body.models),
    [FIRST, ["a/model:free", "c/model:free"]]
  );
  assert.deepEqual(log.cooled, [
    { models: ["b/model:free"], code: "PROVIDER_MODEL_NOT_FOUND", until: NOW + 30 * MINUTE },
  ]);
  assert.equal(log.refreshes, 1);
});

test("a request that turns reasoning off never lists a model that must reason", async () => {
  const roster = {
    ...ROSTER,
    models: ROSTER.models.map((entry) =>
      entry.id === "b/model:free" ? { ...entry, mandatoryReasoning: true } : entry
    ),
  };
  const { send, log } = await harness([completion("a/model:free")], { roster });
  await send({ reasoning: { enabled: false } });
  assert.deepEqual(log.requests[0].body.models, ["a/model:free", "c/model:free", "d/model:free"]);
  assert.deepEqual(log.requests[0].body.reasoning, { enabled: false });
});

test("reasoning a model can't turn off after all goes again without the switch, once", async () => {
  const refusal = () =>
    json(400, {
      error: {
        message: "Reasoning is mandatory for this endpoint and cannot be disabled.",
        code: 400,
      },
    });
  const retried = await harness([refusal(), completion("a/model:free")]);
  assert.equal((await retried.send({ reasoning: { enabled: false } })).status, 200);
  assert.deepEqual(
    retried.log.requests.map(({ body }) => [body.models, body.reasoning]),
    [
      [FIRST, { enabled: false }],
      [FIRST, undefined],
    ]
  );
  assert.deepEqual(retried.log.cooled, []);

  // Refused again without it: the request's own fault, handed back as it came.
  const twice = await harness([refusal(), refusal()]);
  assert.equal((await twice.send({ reasoning: { enabled: false } })).status, 400);
  assert.equal(twice.log.requests.length, 2);
});

test("a model the account's privacy settings rule out is skipped until they change", async () => {
  const { send, log } = await harness([
    json(404, {
      error: {
        code: 404,
        message: "No endpoints found matching your data policy (Free model publication).",
      },
    }),
    completion("d/model:free"),
  ]);
  const response = await send();
  assert.equal(response.status, 200);
  assert.deepEqual(log.cooled, [
    { models: FIRST, code: "PROVIDER_ACCESS_DENIED", until: NOW + 30 * MINUTE },
  ]);
  assert.equal(log.refreshes, 0);
});

test("a success clears the last recorded limit and the answering model's cooldown", async () => {
  const { send, log } = await harness([completion("a/model:free")]);
  await send();
  assert.deepEqual(log.limits, [null]);
  assert.deepEqual(log.cleared, ["a/model:free"]);
});

test("a fallback OpenRouter chose inside the request cools the models it passed over", async () => {
  const { send, log } = await harness([completion("c/model-20261101")]);
  await send();
  assert.deepEqual(log.cooled, [
    {
      models: ["a/model:free", "b/model:free"],
      code: "PROVIDER_UNAVAILABLE",
      until: NOW + 2 * MINUTE,
    },
  ]);
  assert.deepEqual(log.cleared, ["c/model:free"]);
  assert.deepEqual(log.answers, [{ model: "c/model:free", at: NOW, insteadOf: "a/model:free" }]);
});

test("the answering model is matched by its dated slug, the longest listed id first", async () => {
  const { answeringModel } = await load();
  const models = ["google/gemma-4:free", "google/gemma-4-31b-it:free", "meta/muse:free"];
  assert.equal(
    answeringModel(models, "google/gemma-4-31b-it-20260402"),
    "google/gemma-4-31b-it:free"
  );
  assert.equal(answeringModel(models, "google/gemma-4"), "google/gemma-4:free");
  assert.equal(answeringModel(models, "meta/muse:free"), "meta/muse:free");
  assert.equal(answeringModel(models, "other/model"), undefined);
  assert.equal(answeringModel(models, undefined), undefined);
  assert.equal(answeringModel(["only/one:free"], undefined), "only/one:free");
});

test("a cooling model is left out of the request", async () => {
  const { send, log } = await harness([completion("b/model:free")], {
    health: { "a/model:free": { until: NOW + MINUTE, code: "PROVIDER_RATE_LIMITED" } },
  });
  await send();
  assert.deepEqual(log.requests[0].body.models, ["b/model:free", "c/model:free", "d/model:free"]);
  // The model in front answered, so nothing counts as passed over.
  assert.deepEqual(log.answers, [{ model: "b/model:free", at: NOW }]);
});

test("a stream that starts answering is handed on whole", async () => {
  const events = [
    ": OPENROUTER PROCESSING",
    delta("a/model:free", "Hel"),
    delta("a/model:free", "lo."),
    "data: [DONE]",
  ];
  const { send, log } = await harness([sse(...events)]);
  const response = await send({ stream: true });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(await response.text(), events.map((event) => `${event}\n\n`).join(""));
  assert.deepEqual(log.answers, [{ model: "a/model:free", at: NOW }]);
});

test("a stream is handed on as its chunks arrive, not once it has ended", async () => {
  const encoder = new TextEncoder();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(`${delta("a/model:free", "one")}\n\n`));
      await held;
      controller.enqueue(encoder.encode(`${delta("a/model:free", "two")}\n\n`));
      controller.close();
    },
  });
  const { send } = await harness([new Response(body, { status: 200 })]);
  const response = await send({ stream: true });
  const reader = response.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /one/);
  assert.doesNotMatch(first, /two/);
  release();
  const second = new TextDecoder().decode((await reader.read()).value);
  assert.match(second, /two/);
  assert.equal((await reader.read()).done, true);
});

test("a stream whose first event is an error hands over before anything is shown", async () => {
  const failed = `data: ${JSON.stringify({
    error: { code: 502, message: "Provider disconnected" },
    choices: [{ delta: { content: "" }, finish_reason: "error" }],
  })}`;
  const { send, log } = await harness([
    sse(": OPENROUTER PROCESSING", failed),
    sse(delta("d/model:free", "Hi"), "data: [DONE]"),
  ]);
  const response = await send({ stream: true });
  assert.match(await response.text(), /"Hi"/);
  assert.deepEqual(log.requests[1].body.models, SECOND);
  assert.equal(log.requests[1].body.stream, true);
  assert.deepEqual(log.cooled, [
    { models: FIRST, code: "PROVIDER_UNAVAILABLE", until: NOW + 5 * MINUTE },
  ]);
});

test("a stream error with nothing left to try comes back as the HTTP error it amounts to", async () => {
  const failed = `data: ${JSON.stringify({ error: { code: 429, message: "Provider returned error" } })}`;
  const { send, log } = await harness([sse(failed)], { roster: null });
  const response = await send({ stream: true });
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.message, "Provider returned error");
  assert.equal(log.requests.length, 1);
});

test("a stream that stays silent past the deadline is dropped for the next models", async () => {
  let abandoned;
  const silent = ({ init }) => {
    abandoned = init.signal;
    // Keep-alives only: OpenRouter has answered 200, the model has said nothing.
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(": OPENROUTER PROCESSING\n\n"));
        },
      }),
      { status: 200 }
    );
  };
  const { send, log } = await harness([silent, sse(delta("d/model:free", "Hi"), "data: [DONE]")], {
    firstChunkDeadlineMs: 20,
  });
  const response = await send({ stream: true });
  assert.match(await response.text(), /"Hi"/);
  assert.equal(abandoned.aborted, true);
  assert.deepEqual(log.cooled, [
    { models: FIRST, code: "PROVIDER_TIMEOUT", until: NOW + 5 * MINUTE },
  ]);
});

test("an error that arrives in a 200 body is a failure, with its own status", async () => {
  const late = () => json(200, { error: { code: 503, message: "Model is warming up" } });
  const handedOver = await harness([late(), completion("d/model:free")]);
  assert.equal((await handedOver.send()).status, 200);
  assert.deepEqual(handedOver.log.requests[1].body.models, SECOND);
  assert.deepEqual(handedOver.log.cooled[0].code, "PROVIDER_UNAVAILABLE");

  const exhausted = await harness([late()], { roster: null });
  const response = await exhausted.send();
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.message, "Model is warming up");
  assert.deepEqual(exhausted.log.answers, []);
});

test("a whole answer that takes too long is dropped for the next models", async () => {
  const hangs = ({ init }) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () =>
        reject(new DOMException("The operation was aborted.", "AbortError"))
      );
    });
  const { send, log } = await harness([hangs, completion("d/model:free")], {
    wholeAnswerDeadlineMs: 20,
  });
  const response = await send();
  assert.equal(response.status, 200);
  assert.deepEqual(log.cooled, [
    { models: FIRST, code: "PROVIDER_TIMEOUT", until: NOW + 5 * MINUTE },
  ]);
});

test("a failed connection is the caller's to report: no other model is tried", async () => {
  const offline = () => {
    throw new TypeError("Failed to fetch");
  };
  const { send, log } = await harness([offline, completion("d/model:free")]);
  await assert.rejects(send(), /Failed to fetch/);
  assert.equal(log.requests.length, 1);
  assert.deepEqual(log.cooled, []);
});

test("the caller's cancel ends the request without trying another model", async () => {
  const controller = new AbortController();
  const cancelled = ({ init }) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () =>
        reject(new DOMException("The operation was aborted.", "AbortError"))
      );
      controller.abort();
    });
  const { send, log } = await harness([cancelled, completion("d/model:free")]);
  await assert.rejects(send({}, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(log.requests.length, 1);
  assert.deepEqual(log.cooled, []);
});

test("which failures another free model could get past", async () => {
  const { failsOver } = await load();
  for (const code of [
    "PROVIDER_RATE_LIMITED",
    "PROVIDER_UNAVAILABLE",
    "PROVIDER_TIMEOUT",
    "PROVIDER_MODEL_NOT_FOUND",
    "PROVIDER_ACCESS_DENIED",
  ]) {
    assert.equal(failsOver({ code }), true, code);
  }
  for (const code of [
    "PROVIDER_AUTH_FAILED",
    "PROVIDER_QUOTA_EXHAUSTED",
    "PROVIDER_BAD_REQUEST",
    "PROVIDER_PAYLOAD_TOO_LARGE",
    "PROVIDER_ERROR",
  ]) {
    assert.equal(failsOver({ code }), false, code);
  }
  assert.equal(
    failsOver({ code: "PROVIDER_RATE_LIMITED", accountLimit: { window: "minute" } }),
    false
  );
});
