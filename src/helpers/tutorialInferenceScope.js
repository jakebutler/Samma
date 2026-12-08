const { AsyncLocalStorage } = require("node:async_hooks");

// Whisper and llama serve other features concurrently. Keep private request
// diagnostics and the requested Whisper endpoint attached across async retries.
const requests = new AsyncLocalStorage();
let active = 0;

async function withTutorialInference(whisperModelPath, work) {
  active++;
  try {
    return await requests.run({ whisperModelPath }, work);
  } finally {
    active--;
  }
}

function suppressInferenceLog(message) {
  // A resident server's stdio callback can belong to an earlier request.
  return (
    !!requests.getStore() || (active > 0 && /^(whisper|llama)-server std(out|err)$/.test(message))
  );
}

function assertTutorialEndpoint(server) {
  const request = requests.getStore();
  if (
    request &&
    (server.isRemote ||
      server.hostname !== "127.0.0.1" ||
      server.modelPath !== request.whisperModelPath)
  )
    throw Object.assign(new Error("Whisper endpoint changed"), { code: "LOCAL_MODEL_BUSY" });
}

module.exports = { withTutorialInference, suppressInferenceLog, assertTutorialEndpoint };
