const { createHttpTransport } = require("./transport/httpTransport");
const { createRealtimeNudges } = require("./transport/realtime");

// HTTP is the sole owner of refresh. It saves the rotated refresh token
// before using the bearer. Only the bound client opts into sharing that
// in-memory access token with its own private channel.
function createSessionTransport({ onAccessToken, ...options }) {
  if (!onAccessToken) return createHttpTransport(options);
  return createHttpTransport({
    ...options,
    fetch(url, init) {
      const auth = init.headers.Authorization;
      if (auth?.startsWith("Bearer ")) {
        try {
          onAccessToken(auth.slice(7));
        } catch {
          // A socket initialization failure must never block an HTTP round.
        }
      }
      return globalThis.fetch(url, init);
    },
  });
}

function createRealtimeSession({ binding, active, wake, makeRealtime = createRealtimeNudges }) {
  const { url, publishableKey } = binding.backend || {};
  let token, channel;
  let denied = false;
  function stop() {
    const previous = channel;
    channel = token = null;
    previous?.stop();
  }
  function disable() {
    denied = true;
    stop();
  }
  function onAccessToken(next) {
    if (denied || !url || !publishableKey || next === token || !active()) return;
    token = next;
    if (channel) {
      void channel.refreshToken();
      return;
    }
    let joined = false;
    const socket = makeRealtime({
      url,
      publishableKey,
      libraryId: binding.library_id,
      deviceId: binding.device_id,
      getAccessToken: () => (channel === socket ? token : null),
      onNudge() {
        // Every round includes hello, including policy-only changes and rejoins.
        if (channel === socket) wake();
      },
      onState(state, detail) {
        if (channel !== socket) return;
        if (state === "down") {
          // Confirm refusal over HTTP, or let HTTP rotate an expired JWT.
          if (detail?.code === "unauthorized") disable();
          if (denied || joined) wake();
        }
        joined = state === "joined";
      },
    });
    channel = socket;
    void socket.start();
  }
  return { onAccessToken, stop, disable };
}

module.exports = { createSessionTransport, createRealtimeSession };
