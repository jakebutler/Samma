const { projectOrigin } = require("./httpTransport");

const HEARTBEAT_MS = 25000;
const JOIN_TIMEOUT_MS = 30000;

function expiresAt(token) {
  // Only a scheduling hint. The server authenticates the token.
  try {
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    if (Number.isFinite(exp)) return exp * 1000;
  } catch {
    // Opaque tokens can still be rotated via refreshToken().
  }
}

function unauthorized(error) {
  const reason = error?.reason ?? error;
  if ([401, 403].includes(error?.status ?? error?.code)) return true;
  return [error?.code, reason?.code, reason?.message, error?.message, reason].some(
    (value) =>
      typeof value === "string" &&
      /unauthorized|not[ _]authorized|forbidden|not_a_device|refused_device|device[ _]removed|do not have permissions?|permission denied/i.test(
        value
      )
  );
}

// Phoenix v1 JSON frames. The channel is receive-only and never advances the pull cursor.
function createRealtimeNudges({
  url,
  publishableKey,
  libraryId,
  deviceId,
  getAccessToken,
  onNudge,
  onState = () => {},
  WebSocket = require("ws"),
  now = Date.now,
  setTimeout = globalThis.setTimeout,
  clearTimeout = globalThis.clearTimeout,
  random = Math.random,
}) {
  const origin = projectOrigin(url).replace(/^https:/, "wss:");
  const query = new URLSearchParams({ apikey: publishableKey, vsn: "1.0.0" });
  const endpoint = origin + "/realtime/v1/websocket?" + query;
  const topic = "realtime:samma:lib:" + libraryId;
  let state = "stopped";
  let active, retry;
  let failures = 0;
  let ref = 0;

  function transition(next, detail = {}) {
    state = next;
    onState(next, detail);
  }

  function disconnect(clean) {
    const current = active;
    active = null; // Fence late socket events and outstanding session reads, even across restart.
    if (!current) return;
    clearTimeout(current.watchdog);
    clearTimeout(current.rotation);
    clearTimeout(current.burst);
    if (clean) current.socket?.close(1000);
    else current.socket?.terminate();
  }

  function down(current, denied = false) {
    if (current !== active) return;
    disconnect(false);
    if (!denied) {
      // Keep jitter even at the cap (48–60 seconds).
      const base = Math.min(48000, 1000 * 2 ** failures++);
      const delay = base + Math.floor(base * 0.25 * random());
      retry = setTimeout(connect, delay);
    }
    transition("down", denied ? { code: "unauthorized" } : {});
  }

  function send(current, channel, event, payload) {
    const id = String(++ref);
    try {
      current.socket.send(JSON.stringify({ topic: channel, event, payload, ref: id }));
      return id;
    } catch {
      down(current);
    }
  }

  function heartbeat(current) {
    if (current !== active) return;
    if (current.heartbeatRef) return down(current);
    current.watchdog = setTimeout(() => heartbeat(current), HEARTBEAT_MS);
    current.heartbeatRef = send(current, "phoenix", "heartbeat", {});
  }

  function scheduleRotation(current, expiry) {
    clearTimeout(current.rotation);
    const remaining = expiry - now();
    if (!Number.isFinite(remaining)) return;
    const delay = Math.max(1000, remaining - Math.min(60000, remaining / 2));
    current.rotation = setTimeout(refreshToken, Math.min(delay, 2147483647));
  }

  async function refreshToken() {
    const current = active;
    if (state !== "joined") return;
    const request = ++current.tokenRequest;
    try {
      const token = await getAccessToken();
      if (current !== active || request !== current.tokenRequest) return;
      const expiry = expiresAt(token);
      if (!token || expiry <= now()) return down(current);
      current.rotationRef = send(current, topic, "access_token", { access_token: token });
      if (current.rotationRef) scheduleRotation(current, expiry);
    } catch (error) {
      if (request === current.tokenRequest) down(current, unauthorized(error));
    }
  }

  function changed(current, data) {
    if (!data || data.device_id === deviceId) return;
    for (const [key, value] of [
      ["seq", data.seq],
      ["policyRev", data.policy_rev],
    ]) {
      if (Number.isSafeInteger(value) && value >= 0)
        current.pending[key] = Math.max(current.pending[key] ?? 0, value);
    }
    if (current.burst != null || !Object.keys(current.pending).length) return;
    current.burst = setTimeout(() => {
      if (current !== active) return;
      const nudge = current.pending;
      current.pending = {};
      current.burst = null;
      onNudge(nudge);
    }, 250);
  }

  function receive(current, raw) {
    if (current !== active) return;
    let frame;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    if (frame?.topic === "phoenix" && frame.event === "phx_reply") {
      if (current.heartbeatRef && frame.ref === current.heartbeatRef) {
        if (frame.payload?.status !== "ok") return down(current);
        current.heartbeatRef = null;
      }
      return;
    }
    if (frame?.topic !== topic) return;
    const { event, payload } = frame;
    if (
      event === "phx_close" ||
      event === "phx_error" ||
      (event === "system" && payload?.status === "error")
    )
      return down(current, unauthorized(payload));
    if (event === "phx_reply") {
      const joining = state === "connecting";
      const expected = joining ? current.joinRef : current.rotationRef;
      if (!expected || frame.ref !== expected) return;
      if (payload?.status !== "ok")
        return down(current, unauthorized(payload?.response ?? payload));
      if (!joining) {
        current.rotationRef = null;
        return;
      }
      clearTimeout(current.watchdog);
      current.watchdog = setTimeout(() => heartbeat(current), HEARTBEAT_MS);
      failures = 0;
      scheduleRotation(current, current.expiry);
      transition("joined");
      if (current === active) onNudge({ rejoined: true });
    } else if (state === "joined" && event === "broadcast" && payload?.event === "changed") {
      changed(current, payload.payload);
    }
  }

  async function connect() {
    retry = null;
    const current = { pending: {}, tokenRequest: 0 };
    active = current;
    transition("connecting");
    if (current !== active) return;
    current.watchdog = setTimeout(() => down(current), JOIN_TIMEOUT_MS);
    try {
      const token = await getAccessToken();
      if (current !== active) return;
      const expiry = expiresAt(token);
      if (!token || expiry <= now()) return down(current);
      // Send a normal close frame but don't hold the process open waiting for a dead peer.
      const socket = new WebSocket(endpoint, { closeTimeout: 0 });
      current.socket = socket;
      socket.on("unexpected-response", (_, response) => {
        down(current, response.statusCode === 401 || response.statusCode === 403);
      });
      socket.on("error", () => down(current));
      socket.on("close", (code, reason) =>
        down(current, code === 4401 || code === 4403 || unauthorized(reason?.toString()))
      );
      socket.on("message", (raw) => receive(current, raw));
      socket.on("open", () => {
        if (current !== active) return;
        current.joinRef = send(current, topic, "phx_join", {
          config: {
            broadcast: { self: false, ack: false },
            presence: { key: "" },
            private: true,
          },
          access_token: token,
        });
        current.expiry = expiry;
      });
    } catch (error) {
      down(current, unauthorized(error));
    }
  }

  return {
    start() {
      if (active || retry != null) return;
      failures = 0;
      return connect();
    },
    stop() {
      if (state === "stopped") return;
      clearTimeout(retry);
      retry = null;
      disconnect(true);
      transition("stopped");
    },
    refreshToken,
    state: () => state,
  };
}

module.exports = { createRealtimeNudges };
