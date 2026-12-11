import { PROVIDER_ERROR_CODES, providerHttpError } from "../../helpers/providerHttpErrors.js";
import {
  chainBatches,
  freeModelChain,
  OPENROUTER_FREE_MODEL,
  requestDisablesReasoning,
  requestNeeds,
  type FreeModelHealth,
  type FreeRoster,
} from "../../utils/openRouterFreeModels";
import {
  clearFreeModelCooldown,
  coolDownFreeModels,
  ensureFreeRosterFresh,
  readFreeHealth,
  readFreeModeSettings,
  readFreeRoster,
  recordFreeModeAccountLimit,
  recordFreeModeAnswer,
  refreshFreeRosterAfterMissingModel,
  type FreeModeAccountLimit,
  type FreeModeAnswer,
  type FreeModeSettings,
} from "./openRouterFreeState";

// Free mode's failover, at the one place every OpenRouter chat request passes: the
// fetch. A request whose model is `openrouter/free` is sent to the app's ranked free
// models instead, a few per request (OpenRouter moves down `models` itself on a rate
// limit or an outage), and on to the next few when all of those fail before the answer
// starts. Requests for any other model pass through untouched.

const C = PROVIDER_ERROR_CODES;

// How long a stream may stay silent before the next models are tried. Callers give a
// stream a minute to start, so this leaves room for the later attempts.
export const FIRST_CHUNK_DEADLINE_MS = 15_000;
// A whole non-streamed answer. Only a long task (a note summary, ten minutes at the
// caller) outlasts it; a cleanup call ends on its own 30-second deadline first.
export const WHOLE_ANSWER_DEADLINE_MS = 120_000;
// A request the caller gave up on after this long with nothing back counts against the
// model it started on, so the next request starts on another.
const SILENT_STRIKE_MS = 10_000;

const MINUTE = 60_000;
const RATE_LIMIT_COOLDOWN_MS = MINUTE;
const MAX_RATE_LIMIT_COOLDOWN_MS = 10 * MINUTE;
const UNAVAILABLE_COOLDOWN_MS = 5 * MINUTE;
const MISSING_COOLDOWN_MS = 30 * MINUTE;
// OpenRouter skipped it for a later model in the same request; why isn't reported.
const SKIPPED_COOLDOWN_MS = 2 * MINUTE;

export interface FreeFetchDeps {
  fetch: typeof fetch;
  now: () => number;
  readRoster: () => FreeRoster | null;
  readSettings: () => FreeModeSettings;
  readHealth: (now: number) => FreeModelHealth;
  coolDown: (models: readonly string[], code: string, until: number, now: number) => void;
  clearCooldown: (model: string, now: number) => void;
  recordAnswer: (answer: FreeModeAnswer) => void;
  recordAccountLimit: (limit: FreeModeAccountLimit | null) => void;
  ensureFresh: (now: number) => void;
  refreshAfterMissingModel: (now: number) => void;
  firstChunkDeadlineMs?: number;
  wholeAnswerDeadlineMs?: number;
}

interface Failure {
  code: string;
  // Milliseconds the provider asked to wait, from Retry-After.
  retryAfterMs?: number;
  accountLimit?: { window: "day" | "minute"; resetAt?: number };
  dataPolicy?: boolean;
  // The one listed id OpenRouter no longer knows. It refuses the whole list for it.
  missingModel?: string;
  // The request turns reasoning off and a listed model can't.
  reasoningMandatory?: boolean;
}

// OpenRouter's wording for both, as a 400 before any model is tried.
const INVALID_MODEL_ID = /([\w.~-]+\/[\w.:~-]+) is not a valid model ID/i;
const REASONING_MANDATORY = /reasoning is mandatory/i;

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export function isOpenRouterChatUrl(url: string): boolean {
  try {
    const { hostname, pathname } = new URL(url);
    return (
      (hostname === "openrouter.ai" || hostname.endsWith(".openrouter.ai")) &&
      pathname.endsWith("/chat/completions")
    );
  } catch {
    return false;
  }
}

function classify(status: number, body: unknown, headers?: Headers): Failure {
  const error = providerHttpError({
    provider: "OpenRouter",
    status,
    body,
    headers,
    surface: "llm",
  }) as Error & Failure;
  const retryAfter = Number(headers?.get("retry-after"));
  const text = typeof body === "string" ? body : "";
  const missingModel = status === 400 || status === 404 ? text.match(INVALID_MODEL_ID)?.[1] : null;
  return {
    code: error.code,
    ...(missingModel ? { missingModel } : {}),
    ...(status === 400 && REASONING_MANDATORY.test(text) ? { reasoningMandatory: true } : {}),
    ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
    ...(error.accountLimit ? { accountLimit: error.accountLimit } : {}),
    ...(error.dataPolicy ? { dataPolicy: true } : {}),
  };
}

/**
 * Whether another free model could succeed where these failed. A refused key, an
 * account in debt and OpenRouter's own free-model limit are the account's, and a
 * request the API calls malformed is the request's, so none of those is retried.
 */
export function failsOver(failure: Failure): boolean {
  if (failure.accountLimit) return false;
  return (
    failure.code === C.RATE_LIMITED ||
    failure.code === C.UNAVAILABLE ||
    failure.code === C.TIMEOUT ||
    failure.code === C.MODEL_NOT_FOUND ||
    failure.code === C.ACCESS_DENIED
  );
}

function cooldownMs(failure: Failure): number {
  switch (failure.code) {
    case C.RATE_LIMITED:
      return Math.min(
        Math.max(failure.retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS, RATE_LIMIT_COOLDOWN_MS / 2),
        MAX_RATE_LIMIT_COOLDOWN_MS
      );
    case C.MODEL_NOT_FOUND:
      return MISSING_COOLDOWN_MS;
    case C.ACCESS_DENIED:
      // A flagged prompt says nothing about the model; a privacy setting that rules
      // out its providers does, until the user changes it.
      return failure.dataPolicy ? MISSING_COOLDOWN_MS : 0;
    default:
      return UNAVAILABLE_COOLDOWN_MS;
  }
}

const withoutBodyHeaders = (headers: Headers) => {
  const copy = new Headers(headers);
  // The body is handed on already decoded and re-chunked.
  copy.delete("content-encoding");
  copy.delete("content-length");
  return copy;
};

// The first `data:` payload in what has been read of an SSE stream, or null while only
// keep-alive comments (": OPENROUTER PROCESSING") have arrived.
function firstSseData(text: string): string | null {
  for (const line of text.split("\n").slice(0, -1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("data:")) return trimmed.slice(5).trim();
  }
  return null;
}

type StreamStart =
  | { kind: "answer"; response: Response; model?: string }
  | { kind: "error"; failure: Failure; status: number; body: string }
  | { kind: "silent" };

/**
 * Which of the models a request named is the one the answer reports. OpenRouter may
 * report the dated slug ("google/gemma-4-31b-it-20260402") for "google/gemma-4-31b-it:free",
 * so a reported id also matches the listed model it starts with, the longest first.
 */
export function answeringModel(models: readonly string[], reported?: string): string | undefined {
  if (models.length === 1) return models[0];
  if (!reported) return undefined;
  const base = (id: string) => id.replace(/:free$/, "");
  return [...models]
    .sort((a, b) => base(b).length - base(a).length)
    .find((id) => reported === id || reported.startsWith(base(id)));
}

/**
 * Read a stream up to its first event. OpenRouter answers 200 before the model does, so
 * a model that is down shows up here, as an error event or as silence, and can still be
 * replaced. The response handed back replays what was read.
 */
async function awaitStreamStart(
  response: Response,
  deadlineMs: number | null
): Promise<StreamStart> {
  const reader = response.body?.getReader();
  if (!reader) return { kind: "answer", response };
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let text = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silence =
    deadlineMs === null
      ? null
      : new Promise<"silent">((resolve) => {
          timer = setTimeout(() => resolve("silent"), deadlineMs);
        });
  try {
    let ended = false;
    let data: string | null = null;
    while (data === null && !ended) {
      const read = reader.read();
      const next = silence ? await Promise.race([read, silence]) : await read;
      if (next === "silent") {
        // The pending read is abandoned with the stream.
        read.catch(() => {});
        void reader.cancel().catch(() => {});
        return { kind: "silent" };
      }
      if (next.done) {
        ended = true;
        text += decoder.decode();
      } else {
        chunks.push(next.value);
        text += decoder.decode(next.value, { stream: true });
      }
      data = firstSseData(ended ? `${text}\n` : text);
    }
    let model: string | undefined;
    if (data && data !== "[DONE]") {
      try {
        const event = JSON.parse(data);
        if (event?.error) {
          void reader.cancel().catch(() => {});
          const status = Number(event.error.code) || 502;
          return {
            kind: "error",
            status,
            body: data,
            failure: classify(status, data, response.headers),
          };
        }
        if (typeof event?.model === "string") model = event.model;
      } catch {
        // Not JSON: hand it on for the caller's own parser to skip.
      }
    }
    const replay = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (ended) controller.close();
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return {
      kind: "answer",
      model,
      response: new Response(replay, {
        status: response.status,
        statusText: response.statusText,
        headers: withoutBodyHeaders(response.headers),
      }),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createOpenRouterFreeFetch(deps: FreeFetchDeps): typeof fetch {
  const firstChunkDeadlineMs = deps.firstChunkDeadlineMs ?? FIRST_CHUNK_DEADLINE_MS;
  const wholeAnswerDeadlineMs = deps.wholeAnswerDeadlineMs ?? WHOLE_ANSWER_DEADLINE_MS;

  return async (input, init) => {
    if (typeof init?.body !== "string" || !isOpenRouterChatUrl(requestUrl(input))) {
      return deps.fetch(input, init);
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(init.body);
    } catch {
      return deps.fetch(input, init);
    }
    if (body?.model !== OPENROUTER_FREE_MODEL) return deps.fetch(input, init);

    const started = deps.now();
    deps.ensureFresh(started);
    const settings = deps.readSettings();
    const roster = deps.readRoster();
    const chain = freeModelChain(
      // A model that must reason refuses a request that turns reasoning off, and
      // OpenRouter then refuses the whole list.
      roster && requestDisablesReasoning(body)
        ? { ...roster, models: roster.models.filter((model) => !model.mandatoryReasoning) }
        : roster,
      requestNeeds(body),
      settings,
      deps.readHealth(started),
      started
    );
    // OpenRouter's own router closes the list: it also covers a list not fetched yet.
    const attempts = [...chainBatches(chain), [OPENROUTER_FREE_MODEL]];
    const streaming = body.stream === true;
    const callerSignal = init.signal ?? undefined;

    const fail = (models: readonly string[], failure: Failure) => {
      const now = deps.now();
      const listed = models.filter((id) => id !== OPENROUTER_FREE_MODEL);
      const wait = cooldownMs(failure);
      if (wait > 0 && listed.length > 0) deps.coolDown(listed, failure.code, now + wait, now);
      if (failure.code === C.MODEL_NOT_FOUND && listed.length > 0) {
        deps.refreshAfterMissingModel(now);
      }
    };

    const succeed = (models: readonly string[], reported: string | undefined) => {
      const now = deps.now();
      deps.recordAccountLimit(null);
      const listed = answeringModel(models, reported);
      const position = listed ? models.indexOf(listed) : -1;
      // OpenRouter passed over the models before it, for a reason it doesn't report.
      if (position > 0) {
        deps.coolDown(models.slice(0, position), C.UNAVAILABLE, now + SKIPPED_COOLDOWN_MS, now);
      }
      // The router names the model it picked; a listed model is named as listed.
      const model = listed === OPENROUTER_FREE_MODEL ? (reported ?? listed) : (listed ?? reported);
      if (!model) return;
      if (listed && listed !== OPENROUTER_FREE_MODEL) deps.clearCooldown(listed, now);
      deps.recordAnswer({
        model,
        at: now,
        ...(chain[0] && listed !== chain[0] ? { insteadOf: chain[0] } : {}),
      });
    };

    let lastResponse: Response | null = null;
    let reasoningDroppedAt = -1;
    for (let index = 0; index < attempts.length; index += 1) {
      const models = attempts[index];
      const last = index === attempts.length - 1;
      const attemptBody: Record<string, unknown> = { ...body };
      delete attemptBody.models;
      if (reasoningDroppedAt === index) delete attemptBody.reasoning;
      if (models.length > 1) {
        // The whole ordered list, as OpenRouter's fallback examples send it.
        delete attemptBody.model;
        attemptBody.models = models;
      } else {
        attemptBody.model = models[0];
      }
      if (settings.denyDataCollection) {
        attemptBody.provider = {
          ...(attemptBody.provider && typeof attemptBody.provider === "object"
            ? (attemptBody.provider as Record<string, unknown>)
            : {}),
          data_collection: "deny",
        };
      }

      // The last attempt has nothing to hand over to, so it waits as long as the caller does.
      const deadline = new AbortController();
      const signal = callerSignal
        ? AbortSignal.any([callerSignal, deadline.signal])
        : deadline.signal;
      const wholeAnswerTimer =
        !streaming && !last ? setTimeout(() => deadline.abort(), wholeAnswerDeadlineMs) : undefined;
      const attemptStarted = deps.now();

      let response: Response;
      try {
        response = await deps.fetch(input, {
          ...init,
          body: JSON.stringify(attemptBody),
          signal,
        });
      } catch (error) {
        clearTimeout(wholeAnswerTimer);
        if (deadline.signal.aborted && !callerSignal?.aborted) {
          fail(models, { code: C.TIMEOUT });
          continue;
        }
        if (callerSignal?.aborted && deps.now() - attemptStarted >= SILENT_STRIKE_MS) {
          fail(models.slice(0, 1), { code: C.TIMEOUT });
        }
        // A connection that failed is not the model's doing, and the next model
        // would meet the same connection.
        throw error;
      }

      if (!response.ok) {
        clearTimeout(wholeAnswerTimer);
        const text = await response
          .clone()
          .text()
          .catch(() => "");
        const failure = classify(response.status, text, response.headers);
        if (failure.accountLimit) {
          deps.recordAccountLimit({ ...failure.accountLimit, at: deps.now() });
        }
        const { missingModel } = failure;
        if (missingModel && models.includes(missingModel) && !last) {
          // The models listed beside it did nothing wrong: they go again without it.
          fail([missingModel], { code: C.MODEL_NOT_FOUND });
          const rest = models.filter((id) => id !== missingModel);
          if (rest.length > 0) attempts.splice(index + 1, 0, rest);
          lastResponse = response;
          void response.body?.cancel().catch(() => {});
          continue;
        }
        if (failure.reasoningMandatory && "reasoning" in body && reasoningDroppedAt !== index) {
          // The list said this model could turn reasoning off, or the router picked one
          // that can't. The same models go again reasoning as they do by default.
          reasoningDroppedAt = index;
          index -= 1;
          void response.body?.cancel().catch(() => {});
          continue;
        }
        if (!failsOver(failure) || last) {
          if (failsOver(failure)) fail(models, failure);
          return response;
        }
        fail(models, failure);
        lastResponse = response;
        void response.body?.cancel().catch(() => {});
        continue;
      }

      if (streaming) {
        const start = await awaitStreamStart(response, last ? null : firstChunkDeadlineMs).catch(
          (error) => {
            if (callerSignal?.aborted) throw error;
            return { kind: "silent" } as const;
          }
        );
        if (start.kind === "answer") {
          succeed(models, start.model);
          return start.response;
        }
        const failure = start.kind === "error" ? start.failure : { code: C.TIMEOUT };
        if (start.kind === "silent") deadline.abort();
        if (start.kind === "error" && failure.accountLimit) {
          deps.recordAccountLimit({ ...failure.accountLimit, at: deps.now() });
        }
        if (failsOver(failure) && !last) {
          fail(models, failure);
          continue;
        }
        if (failsOver(failure)) fail(models, failure);
        // Nothing left to try. The caller gets the failure as the HTTP error it would
        // have been had OpenRouter known before answering 200.
        return start.kind === "error"
          ? new Response(start.body, {
              status: start.status,
              headers: { "Content-Type": "application/json" },
            })
          : silentStreamResponse();
      }

      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        clearTimeout(wholeAnswerTimer);
        if (deadline.signal.aborted && !callerSignal?.aborted) {
          fail(models, { code: C.TIMEOUT });
          continue;
        }
        throw error;
      }
      clearTimeout(wholeAnswerTimer);
      let parsed: { error?: { code?: unknown }; choices?: unknown; model?: unknown } | null = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        // Handed on as it came; the caller reports what it can't read.
      }
      const rebuilt = (status: number) =>
        new Response(text, {
          status,
          statusText: status === response.status ? response.statusText : "",
          headers: withoutBodyHeaders(response.headers),
        });
      // An error that arrived after the 200 comes as a body with no choices.
      if (parsed?.error && !Array.isArray(parsed.choices)) {
        const status = Number(parsed.error.code) || 502;
        const failure = classify(status, text, response.headers);
        if (failure.accountLimit) {
          deps.recordAccountLimit({ ...failure.accountLimit, at: deps.now() });
        }
        if (failsOver(failure)) fail(models, failure);
        if (failsOver(failure) && !last) {
          lastResponse = rebuilt(status);
          continue;
        }
        // With the error's own status, so the caller classifies it as any other failure.
        return rebuilt(status);
      }
      succeed(models, typeof parsed?.model === "string" ? parsed.model : undefined);
      return rebuilt(response.status);
    }

    // Unreachable: the last attempt always returns or throws.
    return lastResponse ?? deps.fetch(input, init);
  };
}

// A stream that never started, as the gateway timeout it amounts to.
function silentStreamResponse(): Response {
  return new Response(
    JSON.stringify({ error: { code: 504, message: "No free model answered in time" } }),
    { status: 504, headers: { "Content-Type": "application/json" } }
  );
}

/** The fetch every OpenRouter chat request goes through. */
export const openRouterFreeFetch: typeof fetch = createOpenRouterFreeFetch({
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
  readRoster: readFreeRoster,
  readSettings: readFreeModeSettings,
  readHealth: readFreeHealth,
  coolDown: coolDownFreeModels,
  clearCooldown: clearFreeModelCooldown,
  recordAnswer: recordFreeModeAnswer,
  recordAccountLimit: recordFreeModeAccountLimit,
  ensureFresh: ensureFreeRosterFresh,
  refreshAfterMissingModel: refreshFreeRosterAfterMissingModel,
});
